//! App-hosted MCP server (VERBA-14): with `mcp.autoStart: true` in
//! `~/.config/verba/config.json` the app starts `verba-mcp --http` (the Node
//! package `packages/mcp`) as a child process.
//!
//! - **Keys over stdin, never argv or env.** The app reads the keys like the
//!   dictation flow does (env allowlist, then Keychain; the app owns the Keychain
//!   ACL, so no access dialog) and writes them as one JSON line to the child's
//!   stdin. The child's environment is cleared down to `PATH`/`HOME`/
//!   `XDG_CONFIG_HOME`, so `VERBA_*_API_KEY` from the app's env never leak into it.
//! - **Lifecycle without a PID file.** stdin stays open after the key line; the
//!   child exits on EOF. `App::run` ends the process with `std::process::exit`
//!   (no drop handlers), but the OS closes the pipe on quit *and* on a crash.
//! - **Node lookup.** A Finder-launched app has no shell `PATH`: `mcp.nodePath`,
//!   then the path baked in at build time (`VERBA_MCP_NODE`, set by the
//!   `just macos-*` recipes), then the Homebrew locations.
//! - **Trusted files only.** `node` and `cli.js` receive the API keys and run
//!   with Verba's TCC grants (a child counts as the app). Each must be owned by
//!   root or the user, and neither it nor any parent directory may be writable
//!   by other users ([`untrusted_reason`]); the resolved paths are spawned and
//!   re-checked before every restart. This keeps out other accounts; it does
//!   not stop a process of the same user, which can write the user's own files,
//!   and it does not cover the modules `cli.js` loads (`packages/core/dist`,
//!   `node_modules`). A bundled, signed server is the follow-up (VERBA-44).
//! - **Restarts.** Exit code 3 (port in use) is retried [`PORT_RETRIES`] times
//!   [`PORT_RETRY_DELAY`] apart, because after "Verba neu starten" the old
//!   instance's child frees the port only when it sees EOF; then it gives up (a
//!   standalone verba-mcp holds the port). Other exits are restarted at most
//!   [`MAX_RESTARTS`] times per [`RESTART_WINDOW`].
//! - **Logs.** The child's stderr (may contain transcript excerpts) goes to
//!   `<app log dir>/mcp.log`, mode 0600.

use std::ffi::OsString;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager};

pub const DEFAULT_PORT: u16 = 7311;
/// Exit code of verba-mcp when the port is already taken (`packages/mcp/src/http.ts`).
pub const EXIT_PORT_IN_USE: i32 = 3;
pub const MAX_RESTARTS: usize = 3;
pub const RESTART_WINDOW: Duration = Duration::from_secs(60);
/// Port-in-use retries before giving up (covers the restart overlap).
pub const PORT_RETRIES: usize = 5;
pub const PORT_RETRY_DELAY: Duration = Duration::from_secs(2);
/// Group `admin`: may write e.g. `/opt/homebrew/bin` (mode 775) but can use sudo
/// anyway, so its write access is no escalation.
const ADMIN_GID: u32 = 80;
const MIN_NODE_MAJOR: u32 = 20;
const FALLBACK_NODES: [&str; 2] = ["/opt/homebrew/bin/node", "/usr/local/bin/node"];
/// Minimal `PATH` for the child; verba-mcp calls its tools by absolute path.
const CHILD_PATH: &str = "/usr/bin:/bin:/usr/sbin:/sbin";
/// `node` found by `just macos-*` at build time (empty or unset otherwise).
const BAKED_NODE: Option<&str> = option_env!("VERBA_MCP_NODE");
/// `packages/mcp/dist/cli.js` of the checkout this app was built from.
const BAKED_SERVER: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../packages/mcp/dist/cli.js"
);
const LOG_FILE: &str = "mcp.log";
/// mcp.log holds transcript excerpts: emptied at launch once it is larger.
pub const MAX_LOG_BYTES: u64 = 1024 * 1024;

/// The `mcp.*` settings the app needs (the server reads the rest itself).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostConfig {
    pub auto_start: bool,
    pub port: u16,
    pub node_path: Option<PathBuf>,
    pub server_path: Option<PathBuf>,
}

impl HostConfig {
    /// Reads `mcp.*` from a parsed config. Only a literal `true` starts the
    /// server; an invalid port falls back to [`DEFAULT_PORT`].
    pub fn from_json(root: &serde_json::Value) -> Self {
        let mcp = root.get("mcp");
        let get = |k: &str| mcp.and_then(|m| m.get(k));
        let path = |k: &str| {
            get(k)
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(PathBuf::from)
        };
        let port = get("port")
            .and_then(|v| v.as_u64())
            .filter(|p| (1024..=65535).contains(p))
            .map(|p| p as u16)
            .unwrap_or(DEFAULT_PORT);
        Self {
            auto_start: get("autoStart").and_then(|v| v.as_bool()) == Some(true),
            port,
            node_path: path("nodePath"),
            server_path: path("serverPath"),
        }
    }

    /// From the config file; a missing or malformed file means "do not start".
    fn load() -> Self {
        let root = crate::config::config_path()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| serde_json::json!({}));
        Self::from_json(&root)
    }
}

/// All candidates in order: configured, then baked in at build time, then fallbacks.
pub fn candidate_paths(
    configured: Option<&Path>,
    baked: Option<&str>,
    fallbacks: &[&str],
) -> Vec<PathBuf> {
    configured
        .map(Path::to_path_buf)
        .into_iter()
        .chain(baked.filter(|b| !b.trim().is_empty()).map(PathBuf::from))
        .chain(fallbacks.iter().map(PathBuf::from))
        .collect()
}

/// First candidate that `accept` takes. `accept` is called in order and may
/// reject an existing path (e.g. a version-manager shim that cannot run under
/// the child's minimal PATH), so a later candidate still gets its turn.
pub fn resolve_path(
    configured: Option<&Path>,
    baked: Option<&str>,
    fallbacks: &[&str],
    mut accept: impl FnMut(&Path) -> bool,
) -> Option<PathBuf> {
    candidate_paths(configured, baked, fallbacks)
        .into_iter()
        .find(|p| accept(p))
}

/// Major version from `node --version` output (`v20.5.1` → 20).
pub fn node_major(version_output: &str) -> Option<u32> {
    version_output
        .trim()
        .strip_prefix('v')?
        .split('.')
        .next()?
        .parse()
        .ok()
}

/// The child's whole environment: nothing inherited, no key variables.
pub fn child_env(
    home: Option<OsString>,
    xdg_config_home: Option<OsString>,
) -> Vec<(String, OsString)> {
    let mut env = vec![("PATH".to_string(), OsString::from(CHILD_PATH))];
    if let Some(h) = home.filter(|h| !h.is_empty()) {
        env.push(("HOME".to_string(), h));
    }
    if let Some(x) = xdg_config_home.filter(|x| !x.is_empty()) {
        env.push(("XDG_CONFIG_HOME".to_string(), x));
    }
    env
}

/// verba-mcp arguments. Never contains a key: those go over stdin.
pub fn server_args(server: &Path, port: u16) -> Vec<OsString> {
    vec![
        server.as_os_str().to_os_string(),
        "--http".into(),
        "--port".into(),
        port.to_string().into(),
        "--keys-from-stdin".into(),
    ]
}

/// A command with a cleared environment plus exactly `env`.
pub fn build_command(program: &Path, args: &[OsString], env: &[(String, OsString)]) -> Command {
    let mut cmd = Command::new(program);
    cmd.args(args).env_clear();
    for (k, v) in env {
        cmd.env(k, v);
    }
    cmd
}

/// The single stdin line with the keys (absent keys are omitted).
pub fn key_payload(deepgram: Option<&str>, anthropic: Option<&str>) -> String {
    let mut obj = serde_json::Map::new();
    if let Some(d) = deepgram.filter(|d| !d.trim().is_empty()) {
        obj.insert("deepgram".into(), d.trim().into());
    }
    if let Some(a) = anthropic.filter(|a| !a.trim().is_empty()) {
        obj.insert("anthropic".into(), a.trim().into());
    }
    format!("{}\n", serde_json::Value::Object(obj))
}

/// Why one file or directory must not be trusted, from its owner, group and
/// mode; `None` if it may. `my_uid` = the app's user.
pub fn entry_problem(owner: u32, gid: u32, mode: u32, my_uid: u32) -> Option<&'static str> {
    if owner != 0 && owner != my_uid {
        return Some("is owned by another user");
    }
    if mode & 0o002 != 0 {
        return Some("is writable by every user");
    }
    if mode & 0o020 != 0 && gid != 0 && gid != ADMIN_GID {
        return Some("is writable by its group");
    }
    None
}

/// Why `path` must not receive the keys, or `None` if it may: the file (after
/// resolving symlinks) and every parent directory pass [`entry_problem`].
pub fn untrusted_reason(path: &Path, my_uid: u32) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let real = match std::fs::canonicalize(path) {
        Ok(r) => r,
        Err(e) => return Some(format!("{} cannot be resolved: {e}", path.display())),
    };
    for p in real.ancestors() {
        match std::fs::metadata(p) {
            Ok(m) => {
                if let Some(problem) = entry_problem(m.uid(), m.gid(), m.mode(), my_uid) {
                    return Some(format!("{} {problem}", p.display()));
                }
            }
            Err(e) => return Some(format!("{} cannot be checked: {e}", p.display())),
        }
    }
    None
}

fn current_uid() -> u32 {
    extern "C" {
        fn getuid() -> u32;
    }
    // SAFETY: getuid(2) takes no arguments, cannot fail and touches no memory.
    unsafe { getuid() }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Decision {
    Restart(Duration),
    /// Port taken; try again after the delay (the old child may still hold it).
    PortRetry(Duration),
    PortInUse,
    TooManyRestarts,
}

/// What to do after the child exited. `recent_restarts` = restarts within
/// [`RESTART_WINDOW`] before this exit; `port_retries` = consecutive port-in-use
/// exits already retried.
pub fn restart_decision(
    exit_code: Option<i32>,
    recent_restarts: usize,
    port_retries: usize,
) -> Decision {
    if exit_code == Some(EXIT_PORT_IN_USE) {
        return if port_retries < PORT_RETRIES {
            Decision::PortRetry(PORT_RETRY_DELAY)
        } else {
            Decision::PortInUse
        };
    }
    if recent_restarts >= MAX_RESTARTS {
        return Decision::TooManyRestarts;
    }
    Decision::Restart(Duration::from_secs(1 << recent_restarts))
}

/// Opens (appending) the 0600 log file; tightens an existing looser file and
/// empties it once it exceeds [`MAX_LOG_BYTES`] (no unbounded transcript trail).
fn open_log(dir: &Path) -> std::io::Result<File> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(LOG_FILE);
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > MAX_LOG_BYTES) {
        std::fs::remove_file(&path)?;
    }
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(&path)?;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    Ok(file)
}

fn log(file: &mut Option<File>, msg: &str) {
    eprintln!("[Verba] mcp: {msg}");
    if let Some(f) = file.as_mut() {
        let _ = writeln!(f, "[verba app] {msg}");
    }
}

/// Env allowlist first, then the Keychain (same order as the dictation flow).
fn read_key(env_names: [&str; 2], storage_key: &str) -> Option<String> {
    env_names
        .iter()
        .find_map(|n| crate::env::env_var((*n).to_string()))
        .or_else(|| crate::secret::get(storage_key).ok().flatten())
}

fn node_version_ok(node: &Path, env: &[(String, OsString)]) -> bool {
    build_command(node, &["--version".into()], env)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .and_then(|o| node_major(&String::from_utf8_lossy(&o.stdout)))
        .is_some_and(|major| major >= MIN_NODE_MAJOR)
}

/// Starts the supervisor thread if `mcp.autoStart` is on; returns at once.
pub fn start(app: AppHandle) {
    let config = HostConfig::load();
    if !config.auto_start {
        return;
    }
    let log_dir = app.path().app_log_dir().ok();
    if let Err(e) = std::thread::Builder::new()
        .name("verba-mcp-host".into())
        .spawn(move || supervise(config, log_dir))
    {
        eprintln!("[Verba] mcp: could not start the supervisor thread: {e}");
    }
}

fn supervise(config: HostConfig, log_dir: Option<PathBuf>) {
    let mut log_file = log_dir.as_deref().and_then(|d| open_log(d).ok());
    let uid = current_uid();
    let env = child_env(
        std::env::var_os("HOME"),
        std::env::var_os("XDG_CONFIG_HOME"),
    );

    // Every candidate gets a chance: a baked-in version-manager shim may exist
    // but fail under the minimal PATH, while a Homebrew node works.
    let mut rejected: Vec<String> = Vec::new();
    let node = resolve_path(
        config.node_path.as_deref(),
        BAKED_NODE,
        &FALLBACK_NODES,
        |p| {
            if !p.is_file() {
                if config.node_path.as_deref() == Some(p) {
                    rejected.push(format!("mcp.nodePath {} does not exist", p.display()));
                }
                return false;
            }
            // Checked before running it: even `--version` would run it with
            // Verba's grants.
            if let Some(reason) = untrusted_reason(p, uid) {
                rejected.push(format!("{} not trusted: {reason}", p.display()));
                return false;
            }
            let ok = node_version_ok(p, &env);
            if !ok {
                rejected.push(format!(
                    "{} is not a usable Node >= {MIN_NODE_MAJOR}",
                    p.display()
                ));
            }
            ok
        },
    );
    for reason in &rejected {
        log(&mut log_file, &format!("{reason}; skipped"));
    }
    let Some(node) = node else {
        log(
            &mut log_file,
            "no usable node found; set mcp.nodePath in config.json (verba-mcp not started)",
        );
        return;
    };
    if let Some(p) = config.server_path.as_deref().filter(|p| !p.is_file()) {
        log(
            &mut log_file,
            &format!("mcp.serverPath {} does not exist; skipped", p.display()),
        );
    }
    let Some(server) = resolve_path(
        config.server_path.as_deref(),
        Some(BAKED_SERVER),
        &[],
        |p| {
            if !p.is_file() {
                return false;
            }
            match untrusted_reason(p, uid) {
                Some(reason) => {
                    log(
                        &mut log_file,
                        &format!("{} not trusted: {reason}; skipped", p.display()),
                    );
                    false
                }
                None => true,
            }
        },
    ) else {
        log(&mut log_file, "packages/mcp/dist/cli.js not found; run `npm run compile:mcp` or set mcp.serverPath (verba-mcp not started)");
        return;
    };

    // Run exactly the files that were checked: a symlink on the way could be
    // re-pointed between the check and the spawn.
    let (node, server) = match (std::fs::canonicalize(&node), std::fs::canonicalize(&server)) {
        (Ok(n), Ok(s)) => (n, s),
        (Err(e), _) | (_, Err(e)) => {
            log(
                &mut log_file,
                &format!("could not resolve node or cli.js: {e} (verba-mcp not started)"),
            );
            return;
        }
    };

    // Read once: every Keychain read can show an access dialog (always on ad-hoc
    // builds), and port retries and restarts must not repeat it.
    let deepgram = read_key(
        ["VERBA_DEEPGRAM_API_KEY", "DEEPGRAM_API_KEY"],
        "verba.deepgramApiKey",
    );
    let anthropic = read_key(
        ["VERBA_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY"],
        "anthropic-api-key",
    );
    if deepgram.is_none() || anthropic.is_none() {
        log(
            &mut log_file,
            "a Deepgram or Anthropic key is missing; verba_transcribe will report it",
        );
    }
    let mut restarts: Vec<Instant> = Vec::new();
    let mut port_retries = 0;
    loop {
        // Checked again before every (re)start, not only once at launch.
        if let Some(reason) =
            untrusted_reason(&node, uid).or_else(|| untrusted_reason(&server, uid))
        {
            log(&mut log_file, &format!("{reason}; verba-mcp not started"));
            return;
        }
        let stderr = log_file
            .as_ref()
            .and_then(|f| f.try_clone().ok())
            .map(Stdio::from)
            .unwrap_or_else(Stdio::null);
        let spawned = build_command(&node, &server_args(&server, config.port), &env)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(stderr)
            .spawn();
        let mut child = match spawned {
            Ok(c) => c,
            Err(e) => {
                log(&mut log_file, &format!("could not start verba-mcp: {e}"));
                return;
            }
        };
        log(
            &mut log_file,
            &format!(
                "verba-mcp started on 127.0.0.1:{} (pid {})",
                config.port,
                child.id()
            ),
        );
        // Keep the write end open while the child runs: its EOF is the
        // parent-death signal. Dropped only after `wait()` returns.
        let mut lifeline = child.stdin.take();
        if let Some(stdin) = lifeline.as_mut() {
            let payload = key_payload(deepgram.as_deref(), anthropic.as_deref());
            if let Err(e) = stdin
                .write_all(payload.as_bytes())
                .and_then(|_| stdin.flush())
            {
                log(
                    &mut log_file,
                    &format!("could not hand the keys to verba-mcp: {e}"),
                );
            }
        }
        let code = child.wait().ok().and_then(|s| s.code());
        drop(lifeline);

        let now = Instant::now();
        restarts.retain(|t| now.duration_since(*t) < RESTART_WINDOW);
        match restart_decision(code, restarts.len(), port_retries) {
            Decision::PortRetry(delay) => {
                port_retries += 1;
                log(
                    &mut log_file,
                    &format!(
                        "port {} is in use; retry {port_retries}/{PORT_RETRIES} in {}s",
                        config.port,
                        delay.as_secs()
                    ),
                );
                std::thread::sleep(delay);
                continue;
            }
            Decision::PortInUse => {
                log(
                    &mut log_file,
                    &format!(
                        "port {} is still in use after {PORT_RETRIES} retries (is a standalone verba-mcp running?); not restarting",
                        config.port
                    ),
                );
                return;
            }
            Decision::TooManyRestarts => {
                log(&mut log_file, &format!("verba-mcp exited (code {code:?}) {MAX_RESTARTS} times within a minute; giving up"));
                return;
            }
            Decision::Restart(delay) => {
                port_retries = 0;
                log(
                    &mut log_file,
                    &format!(
                        "verba-mcp exited (code {code:?}); restarting in {}s",
                        delay.as_secs()
                    ),
                );
                restarts.push(now);
                std::thread::sleep(delay);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn host_config_is_off_unless_auto_start_is_literally_true() {
        assert!(!HostConfig::from_json(&json!({})).auto_start);
        assert!(!HostConfig::from_json(&json!({ "mcp": { "autoStart": "true" } })).auto_start);
        assert!(!HostConfig::from_json(&json!({ "mcp": true })).auto_start);
        assert!(HostConfig::from_json(&json!({ "mcp": { "autoStart": true } })).auto_start);
    }

    #[test]
    fn host_config_reads_port_and_paths_with_fallbacks() {
        let c = HostConfig::from_json(
            &json!({ "mcp": { "port": 7400, "nodePath": " /n/node ", "serverPath": "" } }),
        );
        assert_eq!(c.port, 7400);
        assert_eq!(c.node_path, Some(PathBuf::from("/n/node")));
        assert_eq!(c.server_path, None);
        for bad in [json!(80), json!(70000), json!("7400"), json!(7400.5)] {
            assert_eq!(
                HostConfig::from_json(&json!({ "mcp": { "port": bad } })).port,
                DEFAULT_PORT
            );
        }
    }

    #[test]
    fn resolve_path_prefers_config_then_baked_then_fallbacks() {
        let all = |_: &Path| true;
        let cfg = PathBuf::from("/cfg/node");
        assert_eq!(
            resolve_path(Some(&cfg), Some("/baked/node"), &FALLBACK_NODES, all),
            Some(cfg.clone())
        );
        assert_eq!(
            resolve_path(None, Some("/baked/node"), &FALLBACK_NODES, all),
            Some(PathBuf::from("/baked/node"))
        );
        assert_eq!(
            resolve_path(None, Some("  "), &FALLBACK_NODES, all),
            Some(PathBuf::from(FALLBACK_NODES[0]))
        );
        let only_usr_local = |p: &Path| p == Path::new("/usr/local/bin/node");
        assert_eq!(
            resolve_path(
                Some(&cfg),
                Some("/baked/node"),
                &FALLBACK_NODES,
                only_usr_local
            ),
            Some(PathBuf::from("/usr/local/bin/node"))
        );
        assert_eq!(resolve_path(None, None, &FALLBACK_NODES, |_| false), None);
    }

    #[test]
    fn resolve_path_tries_next_candidate_when_one_is_rejected() {
        // Baked shim exists but fails the version check; Homebrew node works.
        let mut tried = Vec::new();
        let picked = resolve_path(None, Some("/shims/node"), &FALLBACK_NODES, |p| {
            tried.push(p.to_path_buf());
            p != Path::new("/shims/node")
        });
        assert_eq!(picked, Some(PathBuf::from(FALLBACK_NODES[0])));
        assert_eq!(
            tried,
            vec![
                PathBuf::from("/shims/node"),
                PathBuf::from(FALLBACK_NODES[0])
            ]
        );
    }

    #[test]
    fn candidate_paths_keep_order_and_skip_blank_baked() {
        let cfg = PathBuf::from("/cfg/node");
        let mut expected = vec![cfg.clone(), PathBuf::from("/baked/node")];
        expected.extend(FALLBACK_NODES.iter().map(PathBuf::from));
        assert_eq!(
            candidate_paths(Some(&cfg), Some("/baked/node"), &FALLBACK_NODES),
            expected
        );
        assert_eq!(
            candidate_paths(None, Some(" "), &FALLBACK_NODES).len(),
            FALLBACK_NODES.len()
        );
    }

    #[test]
    fn node_major_parses_version_output() {
        assert_eq!(node_major("v20.5.1\n"), Some(20));
        assert_eq!(node_major("v18.0.0"), Some(18));
        assert_eq!(node_major("20.1.0"), None);
        assert_eq!(node_major(""), None);
    }

    #[test]
    fn server_args_never_contain_a_key() {
        let args = server_args(Path::new("/repo/packages/mcp/dist/cli.js"), 7311);
        let joined: Vec<String> = args
            .iter()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            joined,
            [
                "/repo/packages/mcp/dist/cli.js",
                "--http",
                "--port",
                "7311",
                "--keys-from-stdin"
            ]
        );
    }

    #[test]
    fn child_env_holds_only_path_home_and_xdg() {
        let env = child_env(Some("/Users/x".into()), None);
        let names: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(names, ["PATH", "HOME"]);
        let env = child_env(Some("".into()), Some("/x".into()));
        let names: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        assert_eq!(names, ["PATH", "XDG_CONFIG_HOME"]);
    }

    /// The command really starts from an empty environment: a variable of the
    /// test process (always present: `CARGO_PKG_NAME` is set by cargo test) does
    /// not reach the child.
    #[test]
    fn build_command_clears_the_inherited_environment() {
        assert!(
            std::env::var_os("CARGO_PKG_NAME").is_some(),
            "precondition: cargo sets it for tests"
        );
        let env = child_env(Some("/Users/x".into()), None);
        let out = build_command(Path::new("/usr/bin/env"), &[], &env)
            .output()
            .expect("run /usr/bin/env");
        let printed = String::from_utf8_lossy(&out.stdout);
        let mut names: Vec<&str> = printed
            .lines()
            .filter_map(|l| l.split('=').next())
            .collect();
        names.sort_unstable();
        assert_eq!(names, ["HOME", "PATH"]);
    }

    #[test]
    fn key_payload_is_one_json_line_without_missing_keys() {
        assert_eq!(
            key_payload(Some(" dg "), Some("ant")),
            "{\"anthropic\":\"ant\",\"deepgram\":\"dg\"}\n"
        );
        assert_eq!(key_payload(None, Some("")), "{}\n");
        let tricky = key_payload(Some("a\"b\nc"), None);
        assert_eq!(
            tricky.lines().count(),
            1,
            "a key with a newline stays on one line (JSON escaped)"
        );
        let v: serde_json::Value = serde_json::from_str(tricky.trim_end()).unwrap();
        assert_eq!(v["deepgram"], "a\"b\nc");
    }

    #[test]
    fn restart_decision_respects_port_in_use_and_the_limit() {
        assert_eq!(
            restart_decision(Some(EXIT_PORT_IN_USE), 0, 0),
            Decision::PortRetry(PORT_RETRY_DELAY)
        );
        assert_eq!(
            restart_decision(Some(EXIT_PORT_IN_USE), MAX_RESTARTS, PORT_RETRIES - 1),
            Decision::PortRetry(PORT_RETRY_DELAY),
            "port retries do not use up the crash-restart budget"
        );
        assert_eq!(
            restart_decision(Some(EXIT_PORT_IN_USE), 0, PORT_RETRIES),
            Decision::PortInUse
        );
        assert_eq!(
            restart_decision(Some(1), 0, 0),
            Decision::Restart(Duration::from_secs(1))
        );
        assert_eq!(
            restart_decision(None, 2, 0),
            Decision::Restart(Duration::from_secs(4))
        );
        assert_eq!(
            restart_decision(Some(1), MAX_RESTARTS, 0),
            Decision::TooManyRestarts
        );
    }

    #[test]
    fn entry_problem_allows_root_and_own_files_without_foreign_write_access() {
        let me = 501;
        assert_eq!(entry_problem(me, 20, 0o100755, me), None);
        assert_eq!(entry_problem(0, 0, 0o40755, me), None);
        assert_eq!(entry_problem(0, 0, 0o40775, me), None, "group wheel");
        assert_eq!(
            entry_problem(me, ADMIN_GID, 0o40775, me),
            None,
            "Homebrew's admin-writable bin"
        );
        assert!(
            entry_problem(502, 20, 0o100755, me).is_some(),
            "foreign owner"
        );
        assert!(
            entry_problem(me, 20, 0o100777, me).is_some(),
            "world-writable"
        );
        assert!(
            entry_problem(0, 0, 0o41777, me).is_some(),
            "world-writable even with sticky bit (/tmp)"
        );
        assert!(
            entry_problem(me, 20, 0o100775, me).is_some(),
            "writable by group staff"
        );
    }

    #[test]
    fn untrusted_reason_checks_the_file_and_its_parents() {
        let uid = current_uid();
        let dir = std::env::temp_dir().join(format!("verba-mcp-trust-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let file = dir.join("cli.js");
        std::fs::write(&file, "").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(untrusted_reason(&file, uid), None);

        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o666)).unwrap();
        assert!(untrusted_reason(&file, uid).unwrap().contains("every user"));
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();

        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o777)).unwrap();
        assert!(
            untrusted_reason(&file, uid).is_some(),
            "a world-writable parent"
        );
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();

        // A symlink is judged by its target.
        let link = dir.join("link.js");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert_eq!(untrusted_reason(&link, uid), None);
        assert!(untrusted_reason(&dir.join("missing.js"), uid).is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_log_creates_and_tightens_mode_0600() {
        let dir = std::env::temp_dir().join(format!("verba-mcp-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        drop(open_log(&dir).unwrap());
        let path = dir.join(LOG_FILE);
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        drop(open_log(&dir).unwrap());
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_log_empties_a_file_above_the_cap() {
        let dir = std::env::temp_dir().join(format!("verba-mcp-cap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(LOG_FILE);
        std::fs::write(&path, vec![b'x'; 10]).unwrap();
        drop(open_log(&dir).unwrap());
        assert_eq!(
            std::fs::metadata(&path).unwrap().len(),
            10,
            "small file kept"
        );
        std::fs::write(&path, vec![b'x'; MAX_LOG_BYTES as usize + 1]).unwrap();
        drop(open_log(&dir).unwrap());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn baked_server_path_points_at_the_mcp_package() {
        assert!(BAKED_SERVER.ends_with("/packages/mcp/dist/cli.js"));
    }
}
