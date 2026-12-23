//! Context hints for the transcription (VERBA-68): identifiers from what the
//! user is looking at when a dictation starts, handed to Deepgram as extra
//! keyterms (or to whisper.cpp as part of its initial prompt) for this one
//! recording, after the glossary.
//!
//! Two sources, both best effort and bounded:
//! - **Focused window** (Accessibility): the value of the focused element plus
//!   the text of a bounded walk over the focused window (title, static texts,
//!   text areas). Only when the frontmost app is a configured editor or
//!   terminal (`editorApps` / `terminalApps`), so the text of a mail or chat
//!   window never becomes keyterms. Electron editors (VS Code, Cursor) expose
//!   their editor text only with their own accessibility support on (VS Code:
//!   `editor.accessibilitySupport: "on"`); otherwise only the window title.
//!   Verba never switches it on for them: setting `AXManualAccessibility`
//!   would put VS Code into its screen-reader mode.
//! - **herdr agent pane** (terminal in front): the pane's repo (`detect.rs`);
//!   names declared in its working set (untracked and recently committed
//!   files per `git`). Cached per repo for a short while.
//!
//! Privacy: opt-in (`transcription.contextHints: true`, VERBA-73; the
//! frontend does not call this command otherwise). Nothing while Secure
//! Event Input is on, a secure text field has focus, or the window's title
//! or document names a secret-looking file (`.env`, `*.pem`, `id_rsa`,
//! `credentials`, see [`looks_like_secret_file`]); secret names and the word
//! after them never become terms (see [`safe_words`]). Without the
//! Accessibility grant the window part is skipped silently (no prompt).
//! Terms are never stored or logged, only counted.
//! Pure extraction (`extract_identifiers`, `declared_names`) is unit-tested.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Upper bound of terms per dictation (the glossary comes first and keeps its
/// own budget; core's `truncateKeyterms` trims the joined list to Deepgram's).
pub const MAX_TERMS: usize = 40;
/// At most this many identifiers come from the repo of a herdr pane.
const MAX_REPO_TERMS: usize = 20;
/// Characters of window text that are scanned (a terminal's scrollback can be
/// megabytes; its newest part is at the end).
const MAX_TEXT_CHARS: usize = 100_000;
/// Accessibility nodes visited per window walk, and its time budget.
const MAX_AX_NODES: usize = 2_000;
const AX_WALK_BUDGET: Duration = Duration::from_millis(250);
/// Per AX request: an app that does not answer must not hold the walk for
/// the system default of 6 s.
const AX_MESSAGING_TIMEOUT_SECS: f32 = 0.2;
/// Identifier length bounds (shorter is noise, longer is a hash or a path).
const MIN_LEN: usize = 4;
const MAX_LEN: usize = 40;
/// Repo working set: files read, bytes per file, git time bound, cache life.
const MAX_REPO_FILES: usize = 30;
const MAX_FILE_BYTES: u64 = 256 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_millis(400);
const REPO_CACHE_TTL: Duration = Duration::from_secs(120);

// ---- Pure extraction ----

/// Whether `token` (letters, digits, `_`) looks like a code identifier that
/// a speech model would not spell by itself: snake_case / SCREAMING_SNAKE
/// (an `_` between two letters) or camelCase / PascalCase with at least two
/// humps (a lower-case letter followed by an upper-case one). Plain words,
/// acronyms and numbers are left out: the model knows them, and every term
/// costs keyterm budget.
pub(crate) fn is_identifier_shaped(token: &str) -> bool {
    let len = token.chars().count();
    if !(MIN_LEN..=MAX_LEN).contains(&len) {
        return false;
    }
    if !token.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    if looks_random(token) {
        return false;
    }
    let chars: Vec<char> = token.chars().collect();
    let snake = chars
        .windows(3)
        .any(|w| w[0].is_ascii_alphabetic() && w[1] == '_' && w[2].is_ascii_alphabetic());
    let camel = chars
        .windows(2)
        .any(|w| w[0].is_ascii_lowercase() && w[1].is_ascii_uppercase());
    snake || camel
}

/// Whether `token` looks like a key, token or hash rather than a name (a
/// terminal may show an API key; it must never become a keyterm). Per
/// `_`-separated segment: digits only as a trailing run (`Step10`, not
/// `ab3Cd`), and at most one case change (lower → upper) per three letters
/// (`getUserName` passes, `bwsApAvSRiYgLev` does not).
pub(crate) fn looks_random(token: &str) -> bool {
    token.split('_').any(|seg| {
        let digits_inside = seg.trim_end_matches(|c: char| c.is_ascii_digit()).chars().any(|c| c.is_ascii_digit());
        let chars: Vec<char> = seg.chars().collect();
        let humps = chars.windows(2).filter(|w| w[0].is_ascii_lowercase() && w[1].is_ascii_uppercase()).count();
        let letters = chars.iter().filter(|c| c.is_ascii_alphabetic()).count();
        digits_inside || humps * 3 > letters
    })
}

/// Splits `text` into candidate tokens (runs of ASCII letters, digits and
/// `_`), with leading/trailing underscores removed (`__init__` → `init`).
fn tokens(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .map(|t| t.trim_matches('_'))
        .filter(|t| !t.is_empty())
}

/// Ranks `candidates` by frequency (ties: first seen first), drops case-only
/// duplicates (the more frequent spelling wins) and keeps at most `max`.
fn ranked<'a>(candidates: impl Iterator<Item = &'a str>, max: usize) -> Vec<String> {
    let mut counts: HashMap<&str, (usize, usize)> = HashMap::new();
    for (i, t) in candidates.enumerate() {
        counts.entry(t).or_insert((0, i)).0 += 1;
    }
    let mut list: Vec<(&str, usize, usize)> = counts.into_iter().map(|(t, (n, first))| (t, n, first)).collect();
    list.sort_by(|a, b| b.1.cmp(&a.1).then(a.2.cmp(&b.2)));
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for (t, _, _) in list {
        if out.len() >= max {
            break;
        }
        if seen.insert(t.to_ascii_lowercase()) {
            out.push(t.to_string());
        }
    }
    out
}

/// Name segments whose value next to `=` / `:` is a secret
/// (`API_KEY`, `apiKey`, `DB_PASSWORD`, `accessToken`, `tokenCount`; not
/// `keyterms`). Fail-closed: a false positive only costs a hint.
const SECRET_NAMES: &[&str] = &[
    "key", "apikey", "secret", "token", "password", "passwd", "pwd", "pass", "credential",
    "credentials", "auth", "bearer",
];

/// Substrings that mark a secret name wherever they occur.
const SECRET_SUBSTRINGS: &[&str] = &["passw", "passphr", "secret", "credential", "apikey", "bearer", "cookie"];

/// Suffixes that mark a secret name glued together without a separator
/// (`GITHUBTOKEN`, `PRIVATEKEY`, `AUTHToken`).
const SECRET_SUFFIXES: &[&str] = &["token", "key", "secret", "pass", "pwd", "auth"];

/// Whether any segment of `name` (split at `_`, `-`, `.` and camel humps,
/// trailing digits ignored: `API_KEY2`) is a secret name, the name contains
/// a [`SECRET_SUBSTRINGS`] entry, or it ends in a [`SECRET_SUFFIXES`] entry.
fn is_secret_name(name: &str) -> bool {
    let name = name.trim_matches(|c: char| !c.is_ascii_alphanumeric());
    let lower = name.to_ascii_lowercase();
    if SECRET_SUBSTRINGS.iter().any(|s| lower.contains(s)) {
        return true;
    }
    let letters = lower.trim_end_matches(|c: char| c.is_ascii_digit());
    if SECRET_SUFFIXES.iter().any(|s| letters.ends_with(s)) {
        return true;
    }
    let mut segments: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut prev_lower = false;
    for c in name.chars() {
        if !c.is_ascii_alphanumeric() || (prev_lower && c.is_ascii_uppercase()) {
            segments.push(std::mem::take(&mut current));
        }
        if c.is_ascii_alphanumeric() {
            current.push(c.to_ascii_lowercase());
        }
        prev_lower = c.is_ascii_lowercase();
    }
    segments.push(current);
    segments.iter().any(|seg| SECRET_NAMES.contains(&seg.trim_end_matches(|c: char| c.is_ascii_digit())))
}

/// Whether a whitespace-separated `word` may carry a secret, so none of its
/// tokens may become a term: a part of it looks random (`sk-ant-…`,
/// base64), it is a URL with user info (`postgres://admin:pw@db`), or
/// anywhere in it a value is assigned to a key/secret/token/password name
/// (`API_KEY=…`, `"token":"…"`, `https://host/cb?token=…`).
pub(crate) fn word_is_secretish(word: &str) -> bool {
    if tokens(word).any(looks_random) {
        return true;
    }
    // `-pvalue` (mysql, sshpass): a password glued to its flag.
    if word.starts_with("-p") && !word.starts_with("--") && word.len() > 2 {
        return true;
    }
    if word.find("://").is_some_and(|at| word[at + 3..].contains('@')) {
        return true;
    }
    word.match_indices(['=', ':']).any(|(at, _)| {
        let has_value = word[at + 1..].chars().any(|c| c.is_ascii_alphanumeric());
        has_value && is_secret_name(name_before(word, at))
    })
}

/// The name assigned at the separator at byte `at` of `word`: the run of
/// name characters right before it (closing quotes skipped).
fn name_before(word: &str, at: usize) -> &str {
    let before = word[..at].trim_end_matches(['"', '\'']);
    let start = before
        .char_indices()
        .rev()
        .find(|&(_, c)| !(c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')))
        // Past the whole char: `Größe:` must not slice inside `ß`.
        .map_or(0, |(i, c)| i + c.len_utf8());
    &before[start..]
}

/// Whether `word` on its own introduces a secret as the next word, without
/// `:` / `=`: a bare secret name (`password`, `Bearer`, `Basic`, `token`) or
/// a command-line flag naming one (`--password`, `--api-key`, `-token`, `-p`).
fn introduces_a_value(word: &str) -> bool {
    let w = word.trim_matches(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_')));
    if w.starts_with('-') && is_secret_name(w) {
        return true;
    }
    let bare = w.to_ascii_lowercase();
    w == "-p" || bare == "basic" || SECRET_NAMES.contains(&bare.as_str())
}

/// Whether `word` names a secret (`password`, `"api_key"`, `TOKEN`), before
/// any `:` / `=`.
fn names_a_secret(word: &str) -> bool {
    is_secret_name(word.split([':', '=']).next().unwrap_or(""))
}

/// Whether `word` is only separators (`:`, `=`, quotes, commas).
fn is_separator(word: &str) -> bool {
    word.chars().all(|c| !c.is_ascii_alphanumeric())
}

/// What the end of a word says about the next one (see [`safe_words`]).
struct Lead {
    /// The word has a `:` / `=`.
    has_sep: bool,
    /// It ends in a separator that assigns to a secret name (`"password":`).
    ends_assigned: bool,
    /// Its last part introduces a value (`Bearer`, `--password`).
    introduces: bool,
    /// Its last part names a secret (`DB_PASSWORD`, `env:API_KEY`).
    names_last: bool,
}

fn lead(word: &str) -> Lead {
    let last_sep = word.rfind([':', '=']);
    let last = last_sep.map_or(word, |at| &word[at + 1..]);
    Lead {
        has_sep: last_sep.is_some(),
        ends_assigned: last_sep.is_some_and(|at| {
            !last.chars().any(|c| c.is_ascii_alphanumeric()) && is_secret_name(name_before(word, at))
        }),
        introduces: introduces_a_value(last),
        names_last: is_secret_name(last),
    }
}

/// Whether the word filter treats `word` as a secret name or the start of a
/// value, so it handles the word after it on its own.
fn leads_a_secret(word: &str) -> bool {
    let l = lead(word);
    l.ends_assigned || l.introduces || l.names_last || names_a_secret(word)
}

/// The words of `text` that may become terms: drops every word that may
/// carry a secret (see [`word_is_secretish`]) and the value word after a
/// secret name. When the name is assigned with spaces (`"password":
/// "hunter_two"`, `API_KEY = value`) or introduces its value directly
/// (`--password value`, `Bearer value`, see [`introduces_a_value`]), the name
/// goes as well. A secret name followed by a word without any `:` / `=`
/// (key/value rows in tables, logs, `export` listings: `DB_PASSWORD | value`,
/// a tab, quotes) stays a term, but the next word does not (VERBA-73,
/// fail-closed); a secret name in that value position (`DB_PASSWORD API_KEY
/// value`) is dropped and hands on to the word after it. Not covered: a
/// value in another row than its name (column tables with a header row) and
/// the second word of a value with spaces.
fn safe_words(text: &str) -> Vec<&str> {
    let words: Vec<&str> = text.split_whitespace().collect();
    let mut out = Vec::new();
    let mut i = 0;
    // `words[i]` follows a secret name: it may be its value, never a term.
    let mut value_position = false;
    while i < words.len() {
        let word = words[i];
        // What the end of the word says about the next one: the part after
        // the last `:` / `=` (the whole word without one) may introduce a
        // value (`Authorization:Bearer`) or name a secret (`env:DB_PASSWORD`);
        // a word ending in a separator assigns to the name before it
        // (`"password":`, `url=x&password=`).
        let Lead { has_sep, ends_assigned, introduces, names_last } = lead(word);
        // `API_KEY=value` in one word: the word goes, the next one stays.
        let value_inline = has_sep && !ends_assigned && !introduces && !names_last && names_a_secret(word);
        if ends_assigned || introduces || names_last || value_inline {
            // Separator words (`|`, `=`, quotes) between the name and its value.
            let mut j = i + 1;
            let mut assigned = ends_assigned || introduces;
            while j < words.len() && is_separator(words[j]) {
                assigned |= words[j].contains([':', '=']);
                j += 1;
            }
            let assigned = assigned || (j < words.len() && words[j].starts_with([':', '=']));
            if !assigned && !value_inline && !value_position && !word_is_secretish(word) {
                out.push(word);
            }
            if value_inline || j >= words.len() {
                // `name=value` in one word, or nothing follows.
                value_position = false;
                i = j;
            } else if assigned {
                // `name: value` / `name = value` / `--name value`: skip the value word.
                value_position = false;
                i = j + 1;
            } else {
                // `NAME | value`: the next word is in value position.
                value_position = true;
                i = j;
            }
            continue;
        }
        if !value_position && !word_is_secretish(word) {
            out.push(word);
        }
        value_position = false;
        i += 1;
    }
    out
}

/// Dotfiles that hold credentials.
const SECRET_DOTFILES: &[&str] = &[".envrc", ".netrc", ".pgpass", ".npmrc", ".pypirc", ".git-credentials", ".dockercfg", ".htpasswd"];
/// Extensions of key, certificate and keystore files.
const SECRET_EXTENSIONS: &[&str] = &["pem", "key", "p8", "p12", "pfx", "jks", "keystore", "ppk", "kdbx", "gpg", "asc"];
/// File-name stems of SSH private keys (prefix: `id_rsa`, `id_rsa.old`).
const SSH_KEY_STEMS: &[&str] = &["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];

/// Whether a file name (lower case) looks like it holds secrets: `.env`,
/// `.env.*` / `.env-*` / `.env_*`, `*.env`, a credentials dotfile, a key/certificate file, an SSH
/// private key, or a file named `credentials`, `secret(s)`, `client_secret*`
/// or `service-account*` (the list is not complete; the word filter stays).
fn is_secret_file_name(name: &str) -> bool {
    if [".env.", ".env-", ".env_"].iter().any(|p| name.starts_with(p)) || name.ends_with(".env") || SECRET_DOTFILES.contains(&name) {
        return true;
    }
    if name.rsplit_once('.').is_some_and(|(stem, ext)| !stem.is_empty() && SECRET_EXTENSIONS.contains(&ext)) {
        return true;
    }
    let stem = name.trim_start_matches('.').split('.').next().unwrap_or("");
    SSH_KEY_STEMS.iter().any(|k| stem.starts_with(k))
        || matches!(stem, "credentials" | "secrets" | "secret")
        || ["client_secret", "service-account", "service_account"].iter().any(|p| stem.starts_with(p))
}

/// Whether a window title or document path names a file that looks like it
/// holds secrets (see [`is_secret_file_name`]): each part of it (split at
/// whitespace, path separators, quotes, `:` (`.env:12`, `file://`) and the
/// separators editors put into titles) is checked as a file name. Fail-closed: a false positive only
/// costs the hints of that window. A terminal whose title does not name the
/// file (`zsh` after `cat .env`) is not caught here; [`safe_words`] filters
/// its text.
pub(crate) fn looks_like_secret_file(title_or_path: &str) -> bool {
    title_or_path
        .split(|c: char| c.is_whitespace() || matches!(c, '/' | '\\' | ':' | '|' | '—' | '–' | '"' | '\'' | '`' | '(' | ')' | '[' | ']' | ',' | ';' | '●' | '•'))
        .map(str::to_ascii_lowercase)
        .any(|name| !name.is_empty() && is_secret_file_name(&name))
}

/// Why nothing may be read from a window, before any of its text is read:
/// a secure text field has focus (wins), its title or document names a
/// secret-looking file, or neither could be read (no window, an AX timeout,
/// an untitled window), so the check cannot be made (VERBA-73, fail-closed).
/// `None`: the text may be read.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Withheld {
    Secure,
    SecretFile,
    Unlabeled,
}

pub(crate) fn withheld(secure_focus: bool, title: Option<&str>, document: Option<&str>) -> Option<Withheld> {
    if secure_focus {
        return Some(Withheld::Secure);
    }
    let labels: Vec<&str> = title.into_iter().chain(document).filter(|s| !s.trim().is_empty()).collect();
    if labels.is_empty() {
        return Some(Withheld::Unlabeled);
    }
    labels.into_iter().any(looks_like_secret_file).then_some(Withheld::SecretFile)
}

/// [`withheld`] for the selected text (VERBA-89). An element whose role
/// cannot be read could be a secure field, so it counts as unreadable too.
pub(crate) fn withheld_selection(secure_focus: bool, role: Option<&str>, title: Option<&str>, document: Option<&str>) -> Option<Withheld> {
    withheld(secure_focus, title, document).or_else(|| role.is_none().then_some(Withheld::Unlabeled))
}

/// Reads the selection between two checks: the window may switch to another
/// file (an editor tab) while it is read, so the second check decides too.
pub(crate) fn read_checked(check: impl Fn() -> Option<Withheld>, read: impl FnOnce() -> Option<String>) -> Result<Option<String>, Withheld> {
    if let Some(why) = check() {
        return Err(why);
    }
    let text = read();
    check().map_or(Ok(text), Err)
}

/// Identifiers in free text (window content), most frequent first. Words
/// that may carry a secret contribute nothing (see [`safe_words`]).
pub(crate) fn extract_identifiers(text: &str, max: usize) -> Vec<String> {
    let words = safe_words(text);
    ranked(words.into_iter().flat_map(tokens).filter(|t| is_identifier_shaped(t)), max)
}

/// Keywords after which a source file declares a type (Rust, TS/JS, Java,
/// Kotlin, Swift, Go, Python, C#).
const TYPE_KEYWORDS: &[&str] = &[
    "class", "struct", "enum", "trait", "interface", "type", "protocol", "record", "object",
];
/// Keywords after which a source file declares a function, value or module.
const VALUE_KEYWORDS: &[&str] = &[
    "fn", "function", "def", "func", "const", "static", "val", "var", "let", "mod", "module",
];

/// Names declared in `source` (the token after a declaration keyword), ranked
/// by how often they occur in `source`: identifier-shaped names after any
/// keyword, PascalCase names (a type such as `Surface`) only after a type
/// keyword, so a pattern like `let Some(x)` adds no `Some`.
pub(crate) fn declared_names(source: &str, max: usize) -> Vec<String> {
    let toks: Vec<&str> = tokens(source).collect();
    let mut declared = std::collections::HashSet::new();
    for w in toks.windows(2) {
        let wanted = if TYPE_KEYWORDS.contains(&w[0]) {
            is_identifier_shaped(w[1]) || is_type_name(w[1])
        } else {
            VALUE_KEYWORDS.contains(&w[0]) && is_identifier_shaped(w[1])
        };
        if wanted {
            declared.insert(w[1]);
        }
    }
    ranked(toks.iter().copied().filter(|t| declared.contains(t)), max)
}

/// PascalCase of at least four letters: a type name a speech model would
/// write in lower case.
fn is_type_name(name: &str) -> bool {
    let mut chars = name.chars();
    let pascal = chars.next().is_some_and(|c| c.is_ascii_uppercase())
        && chars.clone().any(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_alphanumeric());
    pascal && name.len() >= 4 && name.len() <= MAX_LEN
}

/// The window terms first (what is on screen right now), then repo terms not
/// already in (case-insensitive), at most `max`.
pub(crate) fn combine(window: Vec<String>, repo: Vec<String>, max: usize) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    window
        .into_iter()
        .chain(repo)
        .filter(|t| seen.insert(t.to_ascii_lowercase()))
        .take(max)
        .collect()
}

/// The last `max` characters of `text` (at a char boundary). When it cuts,
/// the cut-off first line is dropped too: the cut could have lost the secret
/// name in front of its value on that line (`…WORD=value` of
/// `DB_PASSWORD=value`, or the whole name of `DB_PASSWORD | value`), and the
/// word filter only sees what is left. The filter reads across lines, so the
/// first word after the line break (separators such as `|` skipped) may be
/// the value of a name that ended the dropped line (`DB_PASSWORD\nvalue`),
/// so it always goes; while a dropped word itself leads a secret
/// (`DB_PASSWORD value`, `Bearer value`), the next word goes as well, as in
/// the filter's value position. Without a line break after the cut, nothing
/// is kept (fail-closed).
fn tail(text: &str, max: usize) -> &str {
    let len = text.chars().count();
    if len <= max {
        return text;
    }
    let skip = len - max;
    let cut = text.char_indices().nth(skip).map_or("", |(i, _)| &text[i..]);
    let Some(mut rest) = cut.find(['\n', '\r']).map(|i| &cut[i..]) else {
        return "";
    };
    loop {
        let word_start = rest.len() - rest.trim_start().len();
        let after = &rest[word_start..];
        let word_end = after.find(char::is_whitespace).unwrap_or(after.len());
        let word = &after[..word_end];
        if word.is_empty() {
            return "";
        }
        rest = &after[word_end..];
        if !is_separator(word) && !leads_a_secret(word) {
            return rest;
        }
    }
}

/// The window text after the AX walk: the first `vetted` bytes (focused
/// value and title, cleared by the title check) always, the text the walk
/// read only when the walk was `complete`. A walk stopped by a budget may
/// have read a split editor's text before reaching the tab that names its
/// `.env` (fail-closed).
fn walk_result(mut text: String, vetted: usize, complete: bool) -> String {
    if !complete {
        text.truncate(vetted);
    }
    text
}

/// Source files worth reading for declarations.
fn is_source_file(path: &Path) -> bool {
    const EXTS: &[&str] = &[
        "rs", "ts", "tsx", "js", "jsx", "mjs", "java", "kt", "kts", "swift", "go", "py", "cs", "rb",
        "scala", "dart", "c", "h", "cpp", "hpp", "m", "php", "vue", "svelte",
    ];
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| EXTS.contains(&e))
}

/// File paths (repo-relative) from `git` output, one per line, deduplicated,
/// source files only, at most `max`.
pub(crate) fn working_set(outputs: &[String], max: usize) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    outputs
        .iter()
        .flat_map(|o| o.lines())
        .map(str::trim)
        .filter(|l| !l.is_empty() && is_source_file(Path::new(l)))
        .filter(|l| seen.insert(l.to_string()))
        .take(max)
        .map(str::to_string)
        .collect()
}

// ---- Repo (herdr agent pane) ----

/// Repo root → (when collected, its terms).
type RepoCache = Mutex<HashMap<String, (Instant, Vec<String>)>>;

fn repo_cache() -> &'static RepoCache {
    static CACHE: std::sync::OnceLock<RepoCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Config overrides for `git` in an untrusted repo (see [`git`]).
const SAFE_GIT_CONFIG: &[&str] = &[
    "--no-optional-locks",
    "-c", "core.fsmonitor=false",
    "-c", "core.untrackedCache=false",
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.pager=cat",
    "-c", "diff.external=",
    "-c", "log.showSignature=false",
    "-c", "gpg.program=/usr/bin/false",
    "-c", "gpg.ssh.program=/usr/bin/false",
    "-c", "gpg.x509.program=/usr/bin/false",
    // No network: a partial clone would fetch missing objects lazily
    // through the repo's remote/transport config.
    // `protocol.<name>.allow` wins over `protocol.allow`, so each is set.
    "-c", "protocol.allow=never",
    "-c", "protocol.file.allow=never",
    "-c", "protocol.ext.allow=never",
    "-c", "protocol.ssh.allow=never",
    "-c", "protocol.git.allow=never",
    "-c", "protocol.http.allow=never",
    "-c", "protocol.https.allow=never",
    "-c", "core.sshCommand=/usr/bin/false",
    "-c", "core.askPass=/usr/bin/false",
    "-c", "credential.helper=",
    "-c", "diff.renames=false",
];

/// `git -C <root> <args>` bounded by `timeout`; stdout, or why not (no path,
/// no output, so it can be logged).
fn git_within(root: &str, args: &[&str], timeout: Duration) -> Result<String, String> {
    use std::io::Read;
    // The pane's repo may be a foreign clone whose `.git/config` names
    // programs: override every key that makes `ls-files --others` / `log
    // --name-only` run one (fsmonitor hook, signature check via gpg, hooks,
    // pager, external diff), no system config, no index refresh written back.
    // Never pass options that read tracked content (`--modified`, `-p`): a
    // clean/textconv filter's driver name comes from `.gitattributes`, so it
    // cannot be overridden here.
    let mut child = std::process::Command::new("git")
        .args(SAFE_GIT_CONFIG)
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_PROTOCOL_FROM_USER", "0")
        .env("GIT_ASKPASS", "/usr/bin/false")
        .env("SSH_ASKPASS", "/usr/bin/false")
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("spawn failed: {e}"))?;
    let mut stdout = child.stdout.take().ok_or("no stdout pipe")?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = String::new();
        let _ = stdout.read_to_string(&mut buf);
        let _ = tx.send(buf);
    });
    match rx.recv_timeout(timeout) {
        Ok(out) => match child.wait() {
            Ok(status) if status.success() => Ok(out),
            Ok(status) => Err(format!("exited with {status}")),
            Err(e) => Err(format!("wait failed: {e}")),
        },
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(format!("timed out after {timeout:?}"))
        }
    }
}

fn git(root: &str, args: &[&str]) -> Result<String, String> {
    git_within(root, args, GIT_TIMEOUT)
}

/// Declared names of the repo's working set: untracked files, then the
/// files of the last ten commits, both as paths from the repo's top level
/// (the pane may sit in a subdirectory). Only regular files inside the repo
/// are read: a symlink out of it is skipped. Cached per repo only when all
/// `git` calls succeeded, so a slow or failing `git` is retried (and logged)
/// at the next dictation instead of hiding the repo for the cache's life.
fn repo_terms(root: &str) -> Vec<String> {
    if let Ok(cache) = repo_cache().lock() {
        if let Some((at, terms)) = cache.get(root) {
            if at.elapsed() < REPO_CACHE_TTL {
                return terms.clone();
            }
        }
    }
    let top = match git(root, &["rev-parse", "--show-toplevel"]) {
        Ok(out) => PathBuf::from(out.trim_end_matches(['\n', '\r'])),
        Err(reason) => {
            eprintln!("[Verba] context hints: git rev-parse in the pane repo {reason}");
            return Vec::new();
        }
    };
    // `core.worktree` in the repo's config could point the top level anywhere
    // (`$HOME`): only a top level that holds its own `.git` (directory, or
    // file in a linked worktree) and contains the pane's directory counts.
    let (Ok(top), Ok(pane)) = (top.canonicalize(), PathBuf::from(root).canonicalize()) else {
        return Vec::new();
    };
    if !pane.starts_with(&top) || std::fs::symlink_metadata(top.join(".git")).is_err() {
        eprintln!("[Verba] context hints: the pane repo's work tree is outside the pane directory; repo skipped");
        return Vec::new();
    }
    let results = [
        // Untracked files only: `--modified` compares tracked content and may
        // run a clean filter (`filter.<driver>.clean`) named by the repo.
        ("ls-files", git(root, &["ls-files", "--others", "--exclude-standard", "--full-name"])),
        ("log", git(root, &["log", "-n", "10", "--no-show-signature", "--no-ext-diff", "--no-renames", "--name-only", "--format="])),
    ];
    let mut complete = true;
    let mut outputs = Vec::new();
    for (what, result) in results {
        match result {
            Ok(out) => outputs.push(out),
            Err(reason) => {
                complete = false;
                eprintln!("[Verba] context hints: git {what} in the pane repo {reason}");
            }
        }
    }
    let mut source = String::new();
    for rel in working_set(&outputs, MAX_REPO_FILES) {
        // Resolve symlinks, then require the file to stay inside the repo.
        let Ok(path) = top.join(&rel).canonicalize() else { continue };
        let inside = path.starts_with(&top);
        let small = inside && std::fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= MAX_FILE_BYTES);
        if small {
            if let Ok(text) = std::fs::read_to_string(&path) {
                source.push_str(&text);
                source.push('\n');
            }
        }
    }
    let terms = declared_names(&source, MAX_REPO_TERMS);
    if let Ok(mut cache) = repo_cache().lock() {
        cache.retain(|_, (at, _)| at.elapsed() < REPO_CACHE_TTL);
        if complete {
            cache.insert(root.to_string(), (Instant::now(), terms.clone()));
        }
    }
    terms
}

// ---- Focused window (Accessibility) ----

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXUIElementSetMessagingTimeout(element: *const std::ffi::c_void, timeout_in_seconds: f32) -> i32;
}

pub(crate) mod ax {
    use super::*;
    use accessibility::{AXAttribute, AXUIElement};
    use core_foundation::base::{CFType, TCFType};
    use core_foundation::string::CFString;

    pub(crate) fn bounded(el: &AXUIElement) {
        unsafe {
            AXUIElementSetMessagingTimeout(el.as_concrete_TypeRef() as *const std::ffi::c_void, AX_MESSAGING_TIMEOUT_SECS);
        }
    }

    fn get(el: &AXUIElement, name: &'static str) -> Option<CFType> {
        el.attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(name))).ok()
    }

    /// The subrole, read once: `Ok(None)` = the element has none, `Err` = it
    /// could not be read (a timeout, say), so it may be the secure one.
    fn subrole(el: &AXUIElement) -> Result<Option<String>, ()> {
        let Some(value) = present(el, "AXSubrole")? else { return Ok(None) };
        value.downcast::<CFString>().map(|s| Some(s.to_string())).ok_or(())
    }

    /// `Ok(None)` = the app says there is none, `Err` = it could not be read.
    fn present(el: &AXUIElement, name: &'static str) -> Result<Option<CFType>, ()> {
        const NONE: [i32; 2] = [-25205, -25212]; // kAXErrorAttributeUnsupported, kAXErrorNoValue
        match el.attribute(&AXAttribute::<CFType>::new(&CFString::from_static_string(name))) {
            Ok(value) => Ok(Some(value)),
            Err(code) if NONE.contains(&code) => Ok(None),
            Err(_) => Err(()),
        }
    }

    fn string(el: &AXUIElement, name: &'static str) -> Option<String> {
        get(el, name)?.downcast::<CFString>().map(|s| s.to_string())
    }

    pub(crate) fn element(el: &AXUIElement, name: &'static str) -> Option<AXUIElement> {
        get(el, name)?.downcast::<AXUIElement>()
    }

    fn is_secure(el: &AXUIElement) -> bool {
        let secure = |v: Option<String>| v.is_some_and(|s| s == "AXSecureTextField");
        secure(string(el, "AXRole")) || secure(string(el, "AXSubrole"))
    }

    /// The document (`AXDocument`, a file URL or path) of the focused window of
    /// `pid`; no window text is read. `Err` says why there is none (for the
    /// log, without content).
    pub fn document(pid: i32) -> Result<String, &'static str> {
        if !unsafe { AXIsProcessTrusted() } {
            return Err("no Accessibility permission");
        }
        let app = AXUIElement::application(pid);
        bounded(&app);
        let window = element(&app, "AXFocusedWindow").or_else(|| element(&app, "AXMainWindow")).ok_or("no readable window")?;
        bounded(&window);
        string(&window, "AXDocument").filter(|d| !d.is_empty()).ok_or("window reports no document")
    }

    /// Text roles whose value is read in the window walk.
    fn is_text_role(role: &str) -> bool {
        matches!(role, "AXStaticText" | "AXTextArea" | "AXTextField" | "AXHeading")
    }

    /// What may be read from the frontmost app.
    pub enum WindowText {
        /// The text of the focused element and of the focused window.
        Text(String),
        /// A secure text field has focus: nothing may be read.
        Secure,
        /// The window's title or document, or the title/description of an
        /// element in it (a tab, a split editor), names a file that looks like
        /// it holds secrets (`.env`, a key file): nothing is read (VERBA-73).
        SecretFile,
        /// Neither title nor document could be read: the secret-file check
        /// cannot be made, so nothing is read (fail-closed).
        Unlabeled,
    }

    /// The focused window; when there is none (app not active), its main or
    /// first window. AX calls to it are bounded.
    fn focused_window(app: &AXUIElement) -> Option<AXUIElement> {
        let first_window = || app.attribute(&AXAttribute::windows()).ok().and_then(|w| w.iter().next().map(|w| AXUIElement::clone(&w)));
        let window = element(app, "AXFocusedWindow")
            .or_else(|| element(app, "AXMainWindow"))
            .or_else(first_window)?;
        bounded(&window);
        Some(window)
    }

    /// Title and document (a `file://` URL) of a window.
    fn labels(window: Option<&AXUIElement>) -> (Option<String>, Option<String>) {
        (window.and_then(|w| string(w, "AXTitle")), window.and_then(|w| string(w, "AXDocument")))
    }

    /// Title and document of the focused window of `pid`, nothing else of it
    /// (VERBA-88: the file type of an editor window).
    pub(crate) fn window_labels(pid: i32) -> (Option<String>, Option<String>) {
        let app = AXUIElement::application(pid);
        bounded(&app);
        labels(focused_window(&app).as_ref())
    }

    /// The selection of the focused element (VERBA-89).
    pub enum SelectedText {
        Text(String),
        /// No focused element, or it does not expose a selection.
        Unavailable,
        /// Nothing was read.
        Withheld(Withheld),
    }

    /// `AXSelectedText` of the focused element of `pid`, behind fail-closed
    /// checks ([`withheld_selection`]). The title and document are those of the
    /// window that holds the element: [`focused_window`] falls back to another
    /// window, whose harmless title would vouch for text from a secret file.
    pub fn selected_text(pid: i32) -> SelectedText {
        let app = AXUIElement::application(pid);
        bounded(&app);
        let Some(focused) = element(&app, "AXFocusedUIElement") else {
            return SelectedText::Unavailable;
        };
        bounded(&focused);
        // Each read once and decided from that; an unreadable subrole counts as an unread role.
        let subrole = subrole(&focused);
        let role = string(&focused, "AXRole").filter(|_| subrole.is_ok());
        let secure = [role.as_deref(), subrole.as_ref().ok().and_then(|s| s.as_deref())].contains(&Some("AXSecureTextField"));
        let check = || {
            let window = element(&focused, "AXWindow");
            if let Some(window) = &window {
                bounded(window);
            }
            let (title, document) = labels(window.as_ref());
            withheld_selection(secure, role.as_deref(), title.as_deref(), document.as_deref())
        };
        match super::read_checked(check, || string(&focused, "AXSelectedText")) {
            Ok(text) => text.map_or(SelectedText::Unavailable, SelectedText::Text),
            Err(why) => SelectedText::Withheld(why),
        }
    }

    /// Whether the app handles requests right now; a busy or hanging one times out.
    pub fn answers(pid: i32) -> bool {
        let app = AXUIElement::application(pid);
        bounded(&app);
        present(&app, "AXRole").is_ok()
    }

    /// Why no ⌘C may be sent to `pid` (VERBA-98). Unlike [`selected_text`] it
    /// works without a focused element (Electron) and with the window itself as
    /// one (Sublime Text); a password field there turns on Secure Input. The
    /// title must be that of the window with the keyboard focus, never of
    /// another one, or a harmless title would vouch for a secret file.
    pub fn copy_withheld(pid: i32) -> Option<Withheld> {
        let app = AXUIElement::application(pid);
        bounded(&app);
        // A timeout is not "no focused element": it may be a secure field.
        let Ok(focused) = present(&app, "AXFocusedUIElement") else { return Some(Withheld::Unlabeled) };
        if let Some(focused) = focused {
            let Some(focused) = focused.downcast::<AXUIElement>() else { return Some(Withheld::Unlabeled) };
            bounded(&focused);
            let (role, subrole) = (string(&focused, "AXRole"), subrole(&focused));
            // Could be a secure field, as in `withheld_selection`.
            let (Some(role), Ok(subrole)) = (role, subrole) else { return Some(Withheld::Unlabeled) };
            if role == "AXSecureTextField" || subrole.as_deref() == Some("AXSecureTextField") {
                return Some(Withheld::Secure);
            }
        }
        let window = element(&app, "AXFocusedWindow");
        if let Some(window) = &window {
            bounded(window);
        }
        let (title, document) = labels(window.as_ref());
        withheld(false, title.as_deref(), document.as_deref())
    }

    /// The text of the focused element and of the focused window of `pid`.
    /// Both checks (secure field, secret-looking file) come before any text
    /// is read.
    pub fn window_text(pid: i32) -> WindowText {
        let app = AXUIElement::application(pid);
        bounded(&app);
        let focused = element(&app, "AXFocusedUIElement");
        if let Some(focused) = &focused {
            bounded(focused);
        }
        if focused.as_ref().is_some_and(is_secure) {
            return WindowText::Secure;
        }
        let window = focused_window(&app);
        let (title, document) = labels(window.as_ref());
        match withheld(false, title.as_deref(), document.as_deref()) {
            Some(Withheld::SecretFile) => return WindowText::SecretFile,
            Some(_) => return WindowText::Unlabeled,
            None => {}
        }
        let mut text = String::new();
        if let Some(value) = focused.as_ref().and_then(|f| string(f, "AXValue")) {
            text.push_str(tail(&value, MAX_TEXT_CHARS));
            text.push('\n');
        }
        // Checked above: a window with a title or document exists.
        let Some(window) = window else {
            return WindowText::Unlabeled;
        };
        if let Some(title) = title {
            text.push_str(&title);
            text.push('\n');
        }
        // Focused value and title are vetted by the title check above; text
        // the walk reads is vetted only by a full walk (every tab label seen).
        let vetted = text.len();
        let deadline = Instant::now() + AX_WALK_BUDGET;
        let mut queue = std::collections::VecDeque::from([window]);
        let mut visited = 0;
        let mut complete = true;
        while let Some(el) = queue.pop_front() {
            if visited >= MAX_AX_NODES || Instant::now() >= deadline || text.len() >= MAX_TEXT_CHARS {
                complete = false;
                break;
            }
            visited += 1;
            bounded(&el);
            let role = string(&el, "AXRole").unwrap_or_default();
            if role == "AXSecureTextField" || is_secure(&el) {
                continue;
            }
            // A tab or split editor of another file (VS Code with its
            // accessibility support on shows every editor group).
            let labels = [string(&el, "AXTitle"), string(&el, "AXDescription")];
            if labels.iter().flatten().any(|l| looks_like_secret_file(l)) {
                return WindowText::SecretFile;
            }
            if is_text_role(&role) {
                if let Some(value) = string(&el, "AXValue") {
                    text.push_str(tail(&value, MAX_TEXT_CHARS));
                    text.push('\n');
                }
            }
            if let Ok(children) = el.attribute(&AXAttribute::children()) {
                queue.extend(children.iter().map(|c| AXUIElement::clone(&c)));
            }
        }
        WindowText::Text(super::walk_result(text, vetted, complete))
    }
}

// ---- Orchestration ----

/// The context terms for the dictation that is starting, and a short note
/// per source for the log (no content). Never fails: a missing source
/// contributes nothing.
fn collect(editor_apps: &[String], terminal_apps: &[String]) -> (Vec<String>, String) {
    if crate::paste::secure_event_input_enabled() {
        return (Vec::new(), "skipped: secure input".into());
    }
    let Some(front) = crate::detect::frontmost_app() else {
        return (Vec::new(), "skipped: no frontmost app".into());
    };
    let is_editor = editor_apps.iter().any(|a| a == &front.bundle_id);
    let is_terminal = terminal_apps.iter().any(|a| a == &front.bundle_id);
    if !is_editor && !is_terminal {
        return (Vec::new(), format!("skipped: {} not in editorApps/terminalApps", front.bundle_id));
    }
    let (window, window_note) = if unsafe { AXIsProcessTrusted() } {
        match ax::window_text(front.pid) {
            ax::WindowText::Text(text) => {
                let terms = extract_identifiers(&text, MAX_TERMS);
                let note = format!("window {} ({} chars)", terms.len(), text.chars().count());
                (terms, note)
            }
            // A secure text field has focus or a secret-looking file is open:
            // nothing from any source (no title or path in the log).
            ax::WindowText::Secure => return (Vec::new(), "skipped: secure text field focused".into()),
            ax::WindowText::SecretFile => return (Vec::new(), "skipped: window shows a secret-looking file".into()),
            ax::WindowText::Unlabeled => return (Vec::new(), "skipped: window title unreadable".into()),
        }
    } else {
        (Vec::new(), "window skipped (no Accessibility permission)".into())
    };
    let (repo, repo_note) = if is_terminal {
        match crate::detect::query_herdr().and_then(|h| h.repo_root) {
            Some(root) => {
                let terms = repo_terms(&root);
                let note = format!("repo {}", terms.len());
                (terms, note)
            }
            None => (Vec::new(), "repo: no herdr pane".into()),
        }
    } else {
        (Vec::new(), "repo: editor".into())
    };
    (combine(window, repo, MAX_TERMS), format!("{window_note}, {repo_note}"))
}

/// Tauri command: the context terms for this dictation (`[]` on any failure).
/// Runs off the main thread; the frontend bounds how long it waits.
#[tauri::command]
pub async fn context_hints(editor_apps: Vec<String>, terminal_apps: Vec<String>) -> Vec<String> {
    let started = Instant::now();
    let (terms, note) = tauri::async_runtime::spawn_blocking(move || collect(&editor_apps, &terminal_apps))
        .await
        .unwrap_or_else(|err| (Vec::new(), format!("task panicked: {err}")));
    // Counts and reasons only: the terms are screen content.
    eprintln!("[Verba] context hints: {} terms in {} ms ({note})", terms.len(), started.elapsed().as_millis());
    terms
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifier_shapes() {
        for yes in ["getUserName", "TranscriptionSwitch", "user_name", "MAX_TERMS", "iPhone", "Loesung_TSP_10", "parseV2"] {
            assert!(is_identifier_shaped(yes), "{yes}");
        }
        for no in ["hello", "Hello", "HTTP", "JSON", "ab", "a_b", "123abc", "deadbeef1234", "_", "Über"] {
            assert!(!is_identifier_shaped(no), "{no}");
        }
        assert!(!is_identifier_shaped(&format!("a{}B", "x".repeat(40))), "too long");
    }

    #[test]
    fn secret_looking_tokens_are_never_terms() {
        // Synthetic values only (no real key formats in the source).
        for secret in ["bwsApA3vSR4iYg1Lev", "EeOHD31ddKDLnxYsOSnqpg", "k7nTwAA", "tok_9fK2pQ7xL", "AbCdEfGhIjKl", "x2Go_away"] {
            assert!(looks_random(secret), "{secret}");
            assert!(!is_identifier_shaped(secret), "{secret}");
        }
        for name in ["getUserNameFromId", "MAX_TERMS", "fooBar", "Step10", "parseV2", "iPhone", "HTTPServer"] {
            assert!(!looks_random(name), "{name}");
        }
        // The whole word goes: neither the value nor the name next to it.
        let ids = extract_identifiers("export VERBA_KEY=bwsApA3vSR4iYg1Lev # fooBar", 10);
        assert_eq!(ids, vec!["fooBar"]);
    }

    #[test]
    fn words_that_may_carry_a_secret_contribute_nothing() {
        // Dash-separated key: each part alone could look like a name.
        let dashed = ["abc", "DefGhi", "jklMno", "pqr", "StuVwx"].join("-");
        assert!(!word_is_secretish(&dashed), "no random part, no assignment");
        let dashed_random = format!("{dashed}-aB3cD4eF5");
        assert!(word_is_secretish(&dashed_random));
        assert!(word_is_secretish("API_TOKEN=plainLettersValue"));
        assert!(word_is_secretish("\"password\":\"hunterTwo\""));
        assert!(word_is_secretish("Bearer:someLongTokenValue"));
        assert!(!word_is_secretish("user_name=fooBar"), "an ordinary assignment stays");
        assert!(!word_is_secretish("MAX_TERMS"));
        assert_eq!(extract_identifiers("API_TOKEN=plainLettersValue user_name=fooBar", 10), vec!["user_name", "fooBar"]);
    }

    #[test]
    fn spaced_secret_assignments_drop_the_value_word() {
        for text in [
            "\"password\": \"hunter_two\", \"user_name\": \"fooBar\"",
            "password: hunter_two\nuser_name: fooBar",
            "API_KEY = hunter_two\nuser_name = fooBar",
            "API_KEY =hunter_two user_name fooBar",
            "export DB_PASSWORD= hunter_two # user_name fooBar",
        ] {
            let ids = extract_identifiers(text, 10);
            assert!(!ids.iter().any(|t| t == "hunter_two" || t.contains("KEY") || t.contains("PASSWORD")), "{text:?} -> {ids:?}");
            assert!(ids.contains(&"user_name".to_string()) && ids.contains(&"fooBar".to_string()), "{text:?} -> {ids:?}");
        }
        // Names that only contain a secret word are ordinary assignments.
        assert_eq!(extract_identifiers("let keyterms = truncateKeyterms(x); user_name = fooBar", 10),
            vec!["truncateKeyterms", "user_name", "fooBar"]);
        // Fail-closed: any segment or a secret substring counts.
        for name in ["API_KEY", "apiKey", "DB_PASSWORD", "accessToken", "\"password\"", "client-secret",
                     "API_KEY_PROD", "token_value", "tokenCount", "mySecretValue", "dbPasswd", "githubApikey"] {
            assert!(is_secret_name(name), "{name}");
        }
        for name in ["keyterms", "authorName", "keyboard", "user_name"] {
            assert!(!is_secret_name(name), "{name}");
        }
        // A secret name that is not assigned is an ordinary word.
        assert_eq!(extract_identifiers("tokenCount totals tokenCount", 10), vec!["tokenCount"]);
        assert!(extract_identifiers("API_KEY_PROD = hunter_two", 10).is_empty());
    }

    #[test]
    fn the_word_after_a_secret_name_is_dropped_without_an_assignment() {
        // VERBA-73: tables, logs and `export` listings put only spaces, a tab,
        // `|` or quotes between a compound secret name and its value.
        for text in [
            "DB_PASSWORD | hunterTwo\nuser_name fooBar",
            "DB_PASSWORD\thunterTwo\tuser_name\tfooBar",
            "\"DB_PASSWORD\" hunterTwo user_name fooBar",
            "| DB_PASSWORD | hunterTwo | user_name | fooBar |",
            "API_KEY 'hunter_two' user_name fooBar",
            "accessToken \"hunterTwo\", user_name fooBar",
            // A header row of names: each name hands on to the next.
            "DB_PASSWORD API_KEY hunterTwo user_name fooBar",
            "| DB_PASSWORD | API_KEY | hunterTwo | user_name | fooBar |",
            // The name (or `Bearer`) at the end of a word with a separator.
            "curl -H \"Authorization:Bearer hunterTwo\" user_name fooBar",
            "{\"user\":\"bob\",\"password\": \"hunterTwo\"} user_name fooBar",
            "url=x&password= hunterTwo user_name fooBar",
            "env:DB_PASSWORD hunterTwo user_name fooBar",
        ] {
            let ids = extract_identifiers(text, 10);
            assert!(!ids.iter().any(|t| t == "hunterTwo" || t == "hunter_two"), "{text:?} -> {ids:?}");
            assert!(ids.contains(&"user_name".to_string()) && ids.contains(&"fooBar".to_string()), "{text:?} -> {ids:?}");
        }
        // The name itself stays a hint when nothing is assigned to it.
        assert_eq!(extract_identifiers("DB_PASSWORD | hunterTwo", 10), vec!["DB_PASSWORD"]);
    }

    #[test]
    fn a_secure_field_or_a_secret_file_withholds_the_window() {
        assert_eq!(withheld(true, Some(".env — app"), None), Some(Withheld::Secure), "secure wins");
        assert_eq!(withheld(false, Some("app — Zed"), Some("file:///Users/me/proj/.env")), Some(Withheld::SecretFile));
        assert_eq!(withheld(false, Some(".env.local — verba — Visual Studio Code"), None), Some(Withheld::SecretFile));
        assert_eq!(withheld(false, Some("main.rs — verba"), Some("file:///Users/me/proj/main.rs")), None);
        assert_eq!(withheld(false, None, None), Some(Withheld::Unlabeled), "no title to check: fail-closed");
        assert_eq!(withheld(false, Some("  "), None), Some(Withheld::Unlabeled));
        assert_eq!(withheld(false, None, Some("file:///Users/me/proj/main.rs")), None);
    }

    #[test]
    fn a_selection_is_read_only_from_a_known_harmless_element() {
        let area = Some("AXTextArea");
        let note = Some("Notes");
        assert_eq!(withheld_selection(false, area, note, None), None);
        assert_eq!(withheld_selection(true, area, note, None), Some(Withheld::Secure));
        assert_eq!(withheld_selection(false, area, Some(".env"), None), Some(Withheld::SecretFile));
        assert_eq!(withheld_selection(false, area, note, Some("file:///r/.env")), Some(Withheld::SecretFile));
        // Fail-closed: an AX timeout leaves the role or the labels unread.
        assert_eq!(withheld_selection(false, None, note, None), Some(Withheld::Unlabeled));
        assert_eq!(withheld_selection(false, area, None, None), Some(Withheld::Unlabeled));
    }

    #[test]
    fn a_selection_is_dropped_when_the_window_shows_a_secret_file_before_or_after_the_read() {
        let text = || Some("text".to_string());
        assert_eq!(read_checked(|| None, text), Ok(text()));
        assert_eq!(read_checked(|| Some(Withheld::SecretFile), || panic!("must not read")), Err(Withheld::SecretFile));
        for why in [|| Withheld::SecretFile, || Withheld::Unlabeled] {
            let checks = std::cell::Cell::new(0);
            let switched = || {
                checks.set(checks.get() + 1);
                (checks.get() > 1).then(why)
            };
            assert_eq!(read_checked(switched, text), Err(why()));
        }
    }

    #[test]
    fn secret_files_are_recognized_by_title_or_path() {
        for title in [
            ".env — verba — Visual Studio Code",
            ".env.local - Cursor",
            "vim .env.production",
            "● .envrc — app",
            "prod.env",
            "server.pem — certs",
            "tls.key",
            "id_rsa",
            "nano ~/.ssh/id_ed25519",
            "file:///Users/me/.aws/credentials",
            "credentials.json — gcloud",
            "secrets.yaml — deploy — Zed",
            "client_secret.json",
            "~/.netrc",
            "cat ~/.pgpass",
            "store.p12",
            "release.keystore",
            "secret.yaml — deploy — Zed",
            "service-account-prod.json",
            "backup.gpg",
            // Editors and terminals put `:line` after the name.
            "nvim .env:12",
            "~/proj/.env:5 - hx",
            "server.pem:3",
            ".env.local:1",
            "AuthKey_ABC123.p8 — Downloads",
            ".htpasswd",
            ".env-local",
            ".env_prod",
        ] {
            assert!(looks_like_secret_file(title), "{title:?}");
        }
        for title in [
            "keyboard.ts — verba",
            "credentialStore.ts — verba — Visual Studio Code",
            "env.ts",
            "environment.rs",
            "venv",
            "context_hints.rs — verba",
            "zsh",
            "key_points.md",
            "",
        ] {
            assert!(!looks_like_secret_file(title), "{title:?}");
        }
    }

    #[test]
    fn secrets_in_urls_and_after_flags_are_dropped() {
        for text in [
            "export KEYSTORE_PASSPHRASE=hunterTwo user_name fooBar",
            "SESSION_COOKIE hunterTwo user_name fooBar",
            "DATABASE_URL=postgres://admin:hunterTwo@db:5432/app user_name fooBar",
            "open https://host/cb?token=hunterTwo user_name fooBar",
            "curl https://host/x?a=1&api_key=hunterTwo user_name fooBar",
            "mysql -u root --password hunterTwo user_name fooBar",
            "machine host login me password hunterTwo user_name fooBar",
            "Authorization: Bearer hunterTwo user_name fooBar",
            "Authorization: Basic hunterTwo user_name fooBar",
            "gh --api-key hunterTwo user_name fooBar",
            "export API_KEY2=hunterTwo user_name fooBar",
            "GITHUBTOKEN=hunterTwo user_name fooBar",
            "AUTHToken=hunterTwo PRIVATEKEY=hunterTwo user_name fooBar",
            "mysql -u root -p hunterTwo user_name fooBar",
            "mysql -u root -phunterTwo user_name fooBar",
        ] {
            let ids = extract_identifiers(text, 10);
            assert!(!ids.iter().any(|t| t == "hunterTwo"), "{text:?} -> {ids:?}");
            assert!(ids.contains(&"user_name".to_string()) && ids.contains(&"fooBar".to_string()), "{text:?} -> {ids:?}");
        }
        // Paths and plain URLs are not secrets.
        assert_eq!(extract_identifiers("std::fs::read_to_string https://example.com/fooBar", 10),
            vec!["read_to_string", "fooBar"]);
    }

    #[test]
    fn extracts_identifiers_by_frequency_and_drops_prose() {
        let text = "Der TranscriptionSwitch ruft transcribe auf. \
                    let keyterms = truncateKeyterms(glossary); truncateKeyterms(x); \
                    const MAX_TERMS = 40; Hello World https://example.com/fooBar";
        let ids = extract_identifiers(text, 10);
        assert_eq!(ids[0], "truncateKeyterms");
        assert!(ids.contains(&"TranscriptionSwitch".to_string()));
        assert!(ids.contains(&"MAX_TERMS".to_string()));
        assert!(ids.contains(&"fooBar".to_string()));
        assert!(!ids.iter().any(|t| t == "Hello" || t == "transcribe" || t == "keyterms"));
    }

    #[test]
    fn trims_underscores_and_dedupes_case_variants() {
        let ids = extract_identifiers("__init_value__ fooBar FooBar fooBar", 10);
        assert_eq!(ids, vec!["fooBar".to_string(), "init_value".to_string()]);
    }

    #[test]
    fn caps_the_number_of_terms() {
        let text: String = (0..100).map(|i| format!("termNumber{i} ")).collect();
        assert_eq!(extract_identifiers(&text, MAX_TERMS).len(), MAX_TERMS);
    }

    #[test]
    fn non_ascii_text_does_not_panic() {
        let ids = extract_identifiers("Grüße an fooBär und naïveCase ✓ snake_cäse", 10);
        assert!(ids.iter().all(|t| t.is_ascii()));
    }

    #[test]
    fn declared_names_across_languages() {
        let src = "pub fn frontmost_app() {}\nexport class DictationController {}\n\
                   interface ControllerDeps {}\ndef parse_snapshot(x):\nstruct Surface;\n\
                   const MAX_TERMS: usize = 40;\nlet x = 1;\nfn run() {}\n\
                   if let Some(v) = opt {}\nlet Result = 1;\n\
                   DictationController.start(); DictationController.stop();";
        let names = declared_names(src, 20);
        assert_eq!(names[0], "DictationController", "most used first: {names:?}");
        for n in ["frontmost_app", "ControllerDeps", "parse_snapshot", "Surface", "MAX_TERMS"] {
            assert!(names.contains(&n.to_string()), "{n} in {names:?}");
        }
        assert!(!names.iter().any(|n| ["x", "run", "Some", "Result"].contains(&n.as_str())), "{names:?}");
    }

    #[test]
    fn combine_puts_window_first_and_dedupes() {
        let c = combine(
            vec!["fooBar".into(), "bazQux".into()],
            vec!["FooBar".into(), "repoTerm".into()],
            3,
        );
        assert_eq!(c, vec!["fooBar", "bazQux", "repoTerm"]);
        assert_eq!(combine(vec!["aB_c".into()], vec!["dEf".into()], 1).len(), 1);
    }

    #[test]
    fn tail_keeps_the_end_at_a_char_boundary() {
        assert_eq!(tail("abc", 5), "abc");
        assert_eq!(tail("äöü\nxyz abc", 8), " abc", "cuts at a char boundary, then at the next line and word");
        assert_eq!(tail("xäö", 2), "", "no line break after the cut: nothing");
        assert_eq!(tail("abc def", 4), "", "a cut-off line is dropped whole");
        assert_eq!(tail("ab\r\ncd ef\ngh", 9), " ef\ngh");
        // A cut inside, before or behind the secret name must not leave its value.
        for text in [
            "a DB_PASSWORD=hunter_two b\nnext",
            "DB_PASSWORD hunterTwo\nnext",
            "DB_PASSWORD | hunterTwo\nnext",
            "x DB_PASSWORD\nhunterTwo next",
            "x DB_PASSWORD\n\n  hunterTwo next",
            "x\nDB_PASSWORD hunterTwo next",
            "x DB_PASSWORD\n| hunterTwo next",
            "x\nBearer hunterTwo next",
            "x\n| DB_PASSWORD | hunterTwo next",
            "x\n\"password\": hunterTwo next",
            "x DB_PASSWORD\nsecretSauce42 next",
            "x DB_PASSWORD\nAPI_KEY_hunter next",
            "x\nDB_PASSWORD API_KEY hunterTwo next",
        ] {
            for max in 1..=text.chars().count() {
                let words = safe_words(tail(text, max));
                assert!(!words.iter().any(|w| w.contains("hunter")), "{text:?} cut to {max}: {words:?}");
            }
        }
        // The first word after the line break always goes; one that leads a
        // secret takes the next word with it (also when that leads one).
        assert_eq!(tail("x\n| fooBar baz", 13), " baz");
        assert_eq!(tail("x\nDB_PASSWORD value keep", 23), " keep");
        assert_eq!(tail("x\nDB_PASSWORD | API_KEY value keep", 33), " keep");
        assert!(!safe_words(tail("x DB_PASSWORD\nsecretSauce42 next", 30)).contains(&"secretSauce42"));
    }

    #[test]
    fn an_incomplete_walk_keeps_only_the_vetted_text() {
        let text = "focusedValue\nTitle\nsplitEditorText\n".to_string();
        let vetted = "focusedValue\nTitle\n".len();
        assert_eq!(walk_result(text.clone(), vetted, true), text);
        assert_eq!(walk_result(text, vetted, false), "focusedValue\nTitle\n");
    }

    #[test]
    fn non_ascii_words_before_a_separator_do_not_panic() {
        for text in ["Größe: 10", "für: x", "«Hinweis»: y", "Größe:10", "Straße=1 fooBar", "ÄÖÜ_PASSWORD: zz"] {
            let _ = safe_words(text);
            let _ = extract_identifiers(text, 40);
        }
        assert_eq!(name_before("Größe:", "Größe".len()), "e");
        assert_eq!(name_before("ß_PASSWORD=", "ß_PASSWORD".len()), "_PASSWORD");
    }

    #[test]
    fn working_set_keeps_source_files_once() {
        let outputs = vec![
            "src/a.rs\nREADME.md\nsrc/b.ts\n".to_string(),
            "\nsrc/a.rs\nimg/logo.png\nlib/c.py\n".to_string(),
        ];
        assert_eq!(working_set(&outputs, 10), vec!["src/a.rs", "src/b.ts", "lib/c.py"]);
        assert_eq!(working_set(&outputs, 2).len(), 2);
    }

    #[test]
    fn max_terms_matches_the_frontend() {
        let ts = include_str!("../../src/contextHints.ts");
        assert!(
            ts.contains(&format!("export const MAX_CONTEXT_TERMS = {MAX_TERMS};")),
            "MAX_CONTEXT_TERMS in contextHints.ts must equal MAX_TERMS"
        );
    }

    #[test]
    fn repo_config_cannot_make_git_run_a_program() {
        // A repo whose config would run a marker program on `ls-files -m`
        // (fsmonitor) and on `log` (signature check via gpg.program).
        let dir = std::env::temp_dir().join(format!("verba-ctx-evil-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let marker = dir.join("ran");
        let script = dir.join("evil.sh");
        std::fs::write(&script, format!("#!/bin/sh\ntouch '{}'\n", marker.display())).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let root = dir.to_str().unwrap();
        let run = |args: &[&str]| std::process::Command::new("git").arg("-C").arg(root).args(args)
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().unwrap();
        run(&["init", "-q"]);
        std::fs::write(dir.join("a.rs"), "fn foo_bar() {}\n").unwrap();
        run(&["add", "a.rs"]);
        run(&["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "x"]);
        std::fs::write(dir.join("a.rs"), "fn foo_bar() {}\nfn baz_qux() {}\n").unwrap();
        let evil = script.to_str().unwrap();
        run(&["config", "core.fsmonitor", evil]);
        run(&["config", "log.showSignature", "true"]);
        run(&["config", "gpg.program", evil]);
        run(&["config", "core.pager", evil]);
        run(&["config", "filter.x.clean", evil]);
        std::fs::write(dir.join(".gitattributes"), "*.rs filter=x\n").unwrap();
        let slow = Duration::from_secs(10);
        assert!(git_within(root, &["rev-parse", "--show-toplevel"], slow).is_ok());
        assert!(git_within(root, &["ls-files", "--others", "--exclude-standard", "--full-name"], slow).is_ok());
        assert!(git_within(root, &["log", "-n", "10", "--no-show-signature", "--no-ext-diff", "--no-renames", "--name-only", "--format="], slow).is_ok());
        assert!(!marker.exists(), "git ran a program from the repo's config");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repo_terms_of_a_non_repo_is_empty_and_not_cached() {
        let dir = std::env::temp_dir().join(format!("verba-ctx-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_str().unwrap();
        assert!(git(root, &["log", "-n", "1"]).is_err(), "not a repo: git fails");
        assert!(repo_terms(root).is_empty());
        assert!(!repo_cache().lock().unwrap().contains_key(root), "a failed git run is not cached");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn repo_terms_from_a_subdirectory_pane_and_never_outside_the_repo() {
        let base = std::env::temp_dir().join(format!("verba-ctx-sub-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        let sub = repo.join("apps").join("mac");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(base.join("outside.rs"), "fn outside_secret_name() {}\n").unwrap();
        let run = |args: &[&str]| std::process::Command::new("git").arg("-C").arg(&repo).args(args)
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().unwrap();
        run(&["init", "-q"]);
        std::fs::write(repo.join("top.rs"), "fn committed_top_level() {}\n").unwrap();
        run(&["add", "top.rs"]);
        run(&["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "x"]);
        std::fs::write(sub.join("new.rs"), "fn untracked_in_sub() {}\n").unwrap();
        std::os::unix::fs::symlink(base.join("outside.rs"), sub.join("link.rs")).unwrap();
        let terms = repo_terms(sub.to_str().unwrap());
        assert!(terms.contains(&"committed_top_level".to_string()), "{terms:?}");
        assert!(terms.contains(&"untracked_in_sub".to_string()), "{terms:?}");
        assert!(!terms.contains(&"outside_secret_name".to_string()), "a symlink out of the repo is not read: {terms:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_repo_config_work_tree_outside_the_repo_is_refused() {
        let base = std::env::temp_dir().join(format!("verba-ctx-wt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::write(base.join("home_file.rs"), "fn home_only_name() {}\n").unwrap();
        let run = |args: &[&str]| std::process::Command::new("git").arg("-C").arg(&repo).args(args)
            .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().unwrap();
        run(&["init", "-q"]);
        // The work tree points at the parent (think `$HOME`), which contains the pane.
        run(&["config", "core.worktree", base.to_str().unwrap()]);
        let root = repo.to_str().unwrap();
        assert!(repo_terms(root).is_empty());
        assert!(!repo_cache().lock().unwrap().contains_key(root));
        let _ = std::fs::remove_dir_all(&base);
    }
}
