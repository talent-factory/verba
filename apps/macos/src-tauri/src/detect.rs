//! Surface detection for agent-aware template selection. Tier 1 (herdr) is pure
//! JSON parsing over `herdr api snapshot`; tiers 2/3 (AX title, NSWorkspace) live
//! in sibling functions. Every tier degrades to a safe default — detection never
//! aborts the dictation flow.

use std::time::Duration;

pub(crate) struct HerdrAgent {
    pub agent: String,
    pub status: Option<String>,
    pub pane_id: Option<String>,
    /// Repo root for scope resolution, resolved per pane type (see pane_repo_root).
    pub repo_root: Option<String>,
}

/// Repo root for scope resolution, per pane type. Agent pane (`agent` set) ->
/// `cwd`: `foreground_cwd` follows the foreground process, which on a Claude-Code
/// pane is often an MCP subprocess in a foreign repo (measured: 3/4 panes pointed
/// at content-hub/mcp-server), so it would resolve scope against the wrong repo.
/// Shell pane (no agent) -> `foreground_cwd` (more precise than the login cwd),
/// falling back to `cwd`.
pub(crate) fn pane_repo_root(
    agent: Option<&str>,
    cwd: Option<&str>,
    foreground_cwd: Option<&str>,
) -> Option<String> {
    if agent.is_some() {
        cwd.map(|s| s.to_string())
    } else {
        foreground_cwd.or(cwd).map(|s| s.to_string())
    }
}

/// Parses `herdr api snapshot` output; returns the agent whose pane is focused.
pub(crate) fn focused_herdr_agent_from_json(snapshot: &str) -> Option<HerdrAgent> {
    let v: serde_json::Value = serde_json::from_str(snapshot).ok()?;
    let agents = v.get("result")?.get("snapshot")?.get("agents")?.as_array()?;
    herdr_agent(agents.iter().find(|a| a.get("focused").and_then(|f| f.as_bool()).unwrap_or(false))?)
}

fn herdr_agent(a: &serde_json::Value) -> Option<HerdrAgent> {
    let agent = text_of(a, "agent")?;
    let cwd = a.get("cwd").and_then(|c| c.as_str());
    let foreground_cwd = a.get("foreground_cwd").and_then(|c| c.as_str());
    let repo_root = pane_repo_root(Some(&agent), cwd, foreground_cwd);
    Some(HerdrAgent { status: text_of(a, "agent_status"), pane_id: text_of(a, "pane_id"), agent, repo_root })
}

fn text_of(value: &serde_json::Value, key: &str) -> Option<String> {
    value.get(key).and_then(|x| x.as_str()).map(str::to_string)
}

fn list_of<'a>(snapshot: &'a serde_json::Value, key: &str) -> &'a [serde_json::Value] {
    snapshot.get(key).and_then(|x| x.as_array()).map_or(&[][..], Vec::as_slice)
}

/// herdr's focused pane; `None` whenever it is not certain.
fn focused_pane_id(snapshot: &serde_json::Value) -> Option<String> {
    if let Some(id) = text_of(snapshot, "focused_pane_id") {
        return Some(id);
    }
    // `focused` alone may be set once per tab, so it must be unambiguous.
    let mut ids: Vec<String> = list_of(snapshot, "panes")
        .iter()
        .chain(list_of(snapshot, "agents"))
        .filter(|p| p.get("focused").and_then(|f| f.as_bool()).unwrap_or(false))
        .map(|p| text_of(p, "pane_id"))
        .collect::<Option<_>>()?;
    ids.sort();
    ids.dedup();
    if ids.len() == 1 { ids.pop() } else { None }
}

/// The directory of herdr's focused pane, an agent or a plain shell pane (see
/// [`pane_repo_root`] for the two directories). Shell panes are only
/// in `panes`, not in `agents`; `query_herdr` leaves them out on purpose, since
/// `classify` treats everything it returns as an agent surface.
///
/// `None` whenever the pane is not certain: a wrong pane means another repo's
/// terms.
pub(crate) fn focused_pane_dir_from_json(snapshot: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(snapshot).ok()?;
    let snapshot = v.get("result")?.get("snapshot")?;
    let focused_id = focused_pane_id(snapshot)?;
    let is_focused = |p: &&serde_json::Value| text_of(p, "pane_id").as_ref() == Some(&focused_id);
    let pane = list_of(snapshot, "panes").iter().chain(list_of(snapshot, "agents")).find(is_focused)?;
    // herdr may know that an agent runs without naming it (`agent: null`);
    // `foreground_cwd` is then just as unreliable as for a named one.
    let is_agent = list_of(snapshot, "agents").iter().any(|a| is_focused(&a))
        || ["agent", "agent_session", "display_agent"].iter().any(|k| pane.get(*k).is_some_and(|x| !x.is_null()));
    pane_repo_root(is_agent.then_some("agent"), text_of(pane, "cwd").as_deref(), text_of(pane, "foreground_cwd").as_deref())
}

/// herdr's focused pane compared with the one a dictation started in (VERBA-97).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PaneNow {
    /// The same pane, with an agent running in it.
    Same,
    /// The same pane, but no agent confirmed in it.
    SameWithoutAgent,
    /// Another pane, or herdr gave no certain answer.
    Other,
}

fn pane_now_from_json(snapshot: &str, pane: &str) -> PaneNow {
    let v: serde_json::Value = serde_json::from_str(snapshot).unwrap_or_default();
    let snapshot = &v["result"]["snapshot"];
    if focused_pane_id(snapshot).as_deref() != Some(pane) {
        return PaneNow::Other;
    }
    if has_agent(snapshot, pane) { PaneNow::Same } else { PaneNow::SameWithoutAgent }
}

fn has_agent(snapshot: &serde_json::Value, pane: &str) -> bool {
    list_of(snapshot, "agents").iter().any(|a| text_of(a, "pane_id").as_deref() == Some(pane))
}

/// Compares `pane` with herdr's focused pane now. Blocking.
pub(crate) fn pane_now(pane: &str) -> PaneNow {
    ask_herdr_twice().map_or(PaneNow::Other, |out| pane_now_from_json(&out.stdout, pane))
}

/// Whether herdr confirms an agent in `pane`. Without one (it quit, the pane was
/// closed, no usable answer) text sent there could run in a shell.
fn agent_runs_from_json(snapshot: &str, pane: &str) -> bool {
    let v: serde_json::Value = serde_json::from_str(snapshot).unwrap_or_default();
    has_agent(&v["result"]["snapshot"], pane)
}

/// `None` when herdr did not answer.
pub(crate) fn agent_runs_in(pane: &str) -> Option<bool> {
    ask_herdr_twice().map(|out| agent_runs_from_json(&out.stdout, pane))
}

/// Whether the focused window's title names an agent, for a target recognised
/// without a herdr pane. `false` when the title cannot be read.
pub(crate) fn title_names_agent(front: FrontApp, markers: &[String], terminals: &[String]) -> bool {
    let title = focused_window_title(front.pid);
    matches!(classify(Some(front), None, title, markers, terminals, &[]), Surface::Agent { .. })
}

/// What herdr says about its focused pane.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum HerdrPane {
    /// herdr is certainly absent: no herdr process of this user runs, and it is
    /// not installed or has no server.
    NoHerdr,
    /// herdr may run, but gave no directory for its focused pane (also a
    /// timeout or an unknown answer). Callers must not fall back to the
    /// terminal's own directory: that is where herdr was started, possibly
    /// another repo.
    Unresolved,
    Dir(String),
}

/// Whether herdr says that its (default) session has no server.
fn no_server(output: &HerdrOutput) -> bool {
    [&output.stdout, &output.stderr].into_iter().any(|text| {
        serde_json::from_str::<serde_json::Value>(text.trim())
            .is_ok_and(|v| v["error"]["code"] == "server_not_running")
    })
}

/// The answer of `herdr api snapshot`; errors come on stderr as an envelope.
pub(crate) fn herdr_pane_from_output(output: &HerdrOutput) -> HerdrPane {
    if no_server(output) {
        return HerdrPane::NoHerdr;
    }
    focused_pane_dir_from_json(&output.stdout).map_or(HerdrPane::Unresolved, HerdrPane::Dir)
}

/// [`herdr_pane_from_output`] of the running herdr.
pub(crate) fn focused_herdr_pane() -> HerdrPane {
    let answer = herdr_program().map(|program| herdr_snapshot(program.as_os_str()));
    decide_herdr_pane(answer, herdr_process_running)
}

/// `answer`: `None` without a herdr binary, `Some(None)` when it did not answer.
///
/// `server_not_running` speaks only for the default session: a herdr started
/// with `--session` or `--remote` has another socket. So the terminal's window
/// may stand in only when no herdr process runs either.
fn decide_herdr_pane(answer: Option<Option<HerdrOutput>>, process_running: impl FnOnce() -> bool) -> HerdrPane {
    let pane = match answer {
        None => HerdrPane::NoHerdr,
        Some(None) => HerdrPane::Unresolved,
        Some(Some(output)) => herdr_pane_from_output(&output),
    };
    if pane == HerdrPane::NoHerdr && process_running() {
        return HerdrPane::Unresolved;
    }
    pane
}

/// Whether this user runs herdr (client or server); `true` when unknown.
fn herdr_process_running() -> bool {
    match std::process::Command::new("/bin/ps").args(["-xo", "ppid=,ucomm="]).output() {
        Ok(out) if out.status.success() => lists_herdr(&String::from_utf8_lossy(&out.stdout), std::process::id()),
        _ => {
            eprintln!("[Verba] process list unavailable; assuming herdr runs");
            true
        }
    }
}

/// `ps` lines `<ppid> <name>`. Verba's own children do not count: they are the
/// short `herdr api …` calls of the other lookups.
fn lists_herdr(ps: &str, own_pid: u32) -> bool {
    ps.lines()
        .filter_map(|line| line.trim().split_once(' '))
        .any(|(ppid, name)| name.trim() == "herdr" && ppid.parse() != Ok(own_pid))
}

/// The herdr binary on `path` or in the usual install directories: an app
/// started from the Finder gets launchd's PATH, which has neither the shell's
/// entries nor an expanded `~`.
fn find_herdr(path: &std::ffi::OsStr, home: Option<&std::path::Path>) -> Option<std::path::PathBuf> {
    std::env::split_paths(path)
        .filter(|dir| dir.is_absolute())
        .chain(home.into_iter().flat_map(|h| [h.join(".local/bin"), h.join(".cargo/bin")]))
        .chain(["/opt/homebrew/bin".into(), "/usr/local/bin".into()])
        .map(|dir| dir.join("herdr"))
        .find(|program| program.is_file())
}

/// [`find_herdr`] with this process's environment.
pub(crate) fn herdr_program() -> Option<std::path::PathBuf> {
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
    find_herdr(&std::env::var_os("PATH").unwrap_or_default(), home.as_deref())
}

fn ask_herdr() -> Option<HerdrOutput> {
    herdr_snapshot(herdr_program()?.as_os_str())
}

/// Once more after a timeout: without an answer a dictation cannot be delivered.
fn ask_herdr_twice() -> Option<HerdrOutput> {
    ask_herdr().or_else(ask_herdr)
}

/// The focused agent of the running herdr, or `None` when herdr is not running
/// / the call fails / times out / no agent pane is focused.
pub(crate) fn query_herdr() -> Option<HerdrAgent> {
    agent_from_snapshot(&ask_herdr()?.stdout)
}

fn agent_from_snapshot(stdout: &str) -> Option<HerdrAgent> {
    let parsed = focused_herdr_agent_from_json(stdout);
    // JSON that parsed but yielded no focused agent when it *looks* like a
    // herdr envelope is a possible schema drift — surface it rather than
    // silently reporting "no agent".
    if parsed.is_none() && stdout.trim_start().starts_with('{') {
        eprintln!("[Verba] herdr snapshot parsed but no focused agent was found (possible schema drift)");
    }
    parsed
}

/// What `herdr api snapshot` printed.
#[derive(Default)]
pub(crate) struct HerdrOutput {
    pub stdout: String,
    pub stderr: String,
}

/// Shells out to `herdr api snapshot` and returns its output. Not unit-tested —
/// it touches the environment; the parsing on top of it is tested below.
fn herdr_snapshot(program: &std::ffi::OsStr) -> Option<HerdrOutput> {
    // `std::process::Command` has no built-in timeout; herdr answers a local
    // socket in milliseconds. Spawn with a piped stdout, read it on a short-lived
    // thread, and bound the wait — so a hung herdr can be killed rather than left
    // to linger. Every distinguishable failure is logged, matching the eprintln!
    // convention of the sibling modules (transcribe.rs, store.rs); only "herdr not
    // installed" stays silent, since that is the common, benign case.
    let mut child = match std::process::Command::new(program)
        .args(["api", "snapshot"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(err) => {
            if err.kind() != std::io::ErrorKind::NotFound {
                eprintln!("[Verba] herdr invocation failed: {err}");
            }
            return None;
        }
    };

    let (mut stdout, mut stderr) = (child.stdout.take()?, child.stderr.take()?);
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        use std::io::Read;
        let mut out = HerdrOutput::default();
        // One after the other: herdr's errors are one short line, far below
        // what a pipe buffers.
        let result = stdout
            .read_to_string(&mut out.stdout)
            .and_then(|_| stderr.read_to_string(&mut out.stderr))
            .map(|_| out);
        let _ = tx.send(result);
    });

    match rx.recv_timeout(Duration::from_millis(500)) {
        Ok(Ok(output)) => {
            // A non-zero exit is an actionable "herdr present but broken" signal
            // (distinct from "not installed"), so surface it.
            if let Ok(status) = child.wait() {
                if !status.success() {
                    eprintln!("[Verba] herdr api snapshot exited with {status}; treating as no agent");
                }
            }
            Some(output)
        }
        Ok(Err(err)) => {
            let _ = child.wait();
            eprintln!("[Verba] reading herdr snapshot failed: {err}");
            None
        }
        Err(_) => {
            eprintln!("[Verba] herdr api snapshot timed out after 500ms; killing it and treating as no agent");
            let _ = child.kill();
            let _ = child.wait();
            None
        }
    }
}

// ---- Tier 3: frontmost application (NSWorkspace) ----

#[derive(Clone)]
pub(crate) struct FrontApp {
    pub bundle_id: String,
    pub pid: i32,
}

/// The frontmost application's bundle identifier + pid via NSWorkspace, or
/// `None` if there is no frontmost app / it has no bundle id.
pub(crate) fn frontmost_app() -> Option<FrontApp> {
    use objc2_app_kit::NSWorkspace;
    let workspace = NSWorkspace::sharedWorkspace();
    let app = workspace.frontmostApplication()?;
    let bundle_id = app.bundleIdentifier()?.to_string();
    let pid = app.processIdentifier();
    Some(FrontApp { bundle_id, pid })
}

// ---- Tier 2: focused-window title (Accessibility) ----

/// The title of the focused window of the app with `pid`, via the Accessibility
/// API. `None` on any AX failure (incl. the known `-25204` even when trusted,
/// apps that don't expose titles, or a sheet-only focus).
pub(crate) fn focused_window_title(pid: i32) -> Option<String> {
    use accessibility::{AXAttribute, AXUIElement};
    use core_foundation::base::CFType;
    use core_foundation::string::CFString;
    let app = AXUIElement::application(pid);
    // A hung app must not hold up the start or, at delivery, the front.
    crate::context_hints::ax::bounded(&app);
    // The crate has no typed `focused_window` accessor; build the attribute by name.
    let focused = AXAttribute::<CFType>::new(&CFString::from_static_string("AXFocusedWindow"));
    let window = match app.attribute(&focused) {
        Ok(w) => w.downcast::<AXUIElement>()?,
        Err(e) => {
            warn_ax_title_failure_once(&e);
            return None;
        }
    };
    crate::context_hints::ax::bounded(&window);
    match window.attribute(&AXAttribute::title()) {
        Ok(title) => Some(title.to_string()),
        Err(e) => {
            warn_ax_title_failure_once(&e);
            None
        }
    }
}

/// Logs the first Accessibility title-read failure per process, then stays quiet.
///
/// Unlike `query_herdr`, which distinguishes its failure modes, the AX crate
/// surfaces the benign `-25204` ("cannot complete") even for a trusted app — so
/// logging every miss would spam. But logging *nothing* (the previous behavior)
/// left a genuine AX regression invisible: agent detection silently falls through
/// to `Generic`. Logging once bounds the noise while keeping a real breakage
/// diagnosable.
fn warn_ax_title_failure_once<E: std::fmt::Debug>(err: &E) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static WARNED: AtomicBool = AtomicBool::new(false);
    if !WARNED.swap(true, Ordering::Relaxed) {
        eprintln!(
            "[Verba] Accessibility window-title read failed ({err:?}); title-based agent \
             detection is degraded. Benign if seen once (AX -25204 fires even when trusted); \
             if agent templates stop applying, re-grant Accessibility permission."
        );
    }
}

// ---- Orchestration ----

/// The detected surface, serialized to the frontend as `{ "class": "...", ... }`.
/// A tagged enum makes illegal states unrepresentable (no `agent` payload on a
/// non-agent surface, no `agent` variant without an agent name) and gives
/// `classify` compiler-checked exhaustiveness. The `#[serde(tag = "class")]`
/// shape is wire-compatible with the `DetectedSurface` type the TS host reads.
#[derive(serde::Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "class", rename_all = "lowercase")]
pub enum Surface {
    Generic,
    Editor,
    Agent {
        agent: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        #[serde(rename = "paneId", skip_serializing_if = "Option::is_none")]
        pane_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cwd: Option<String>,
    },
}

fn generic() -> Surface {
    Surface::Generic
}

/// Pure decision logic — see the "Surface-class decision" contract.
pub(crate) fn classify(
    front: Option<FrontApp>,
    herdr: Option<HerdrAgent>,
    title: Option<String>,
    markers: &[String],
    terminals: &[String],
    editors: &[String],
) -> Surface {
    let front = match front {
        Some(f) => f,
        None => return generic(),
    };
    if editors.iter().any(|e| e == &front.bundle_id) {
        return Surface::Editor;
    }
    if terminals.iter().any(|t| t == &front.bundle_id) {
        if let Some(h) = herdr {
            return Surface::Agent { agent: h.agent, status: h.status, pane_id: h.pane_id, cwd: h.repo_root };
        }
        if let Some(t) = title {
            let lc = t.to_lowercase();
            if let Some(m) = markers.iter().find(|m| lc.contains(&m.to_lowercase())) {
                return Surface::Agent { agent: m.clone(), status: None, pane_id: None, cwd: None };
            }
        }
        return generic();
    }
    generic()
}

/// Runs the tiers for `front` and classifies; also herdr's focused pane (agent
/// or shell) of a terminal. Blocking (herdr, AX).
fn surface_of(front: Option<FrontApp>, agent_markers: &[String], terminal_apps: &[String], editor_apps: &[String]) -> (Surface, StartPane) {
    // The costly tiers (herdr shell-out, AX title lookup) only matter for a
    // focused terminal — the sole surface classify() can turn into "agent".
    // Skip them for editors and unknown apps, avoiding a per-dictation herdr
    // call and an unnecessary Accessibility touch. This reuses classify()'s
    // exact terminal predicate, so the shortcut can never change the outcome.
    let terminal = front.as_ref().filter(|f| terminal_apps.iter().any(|t| t == &f.bundle_id));
    let Some(terminal) = terminal else {
        return (classify(front, None, None, agent_markers, terminal_apps, editor_apps), StartPane::NoHerdr);
    };
    let title = focused_window_title(terminal.pid);
    let (herdr, pane) = match herdr_host(terminal.pid, terminal_apps) {
        HerdrHost::Nowhere | HerdrHost::Elsewhere => (None, StartPane::NoHerdr),
        HerdrHost::Here | HerdrHost::Unknown => {
            start_pane(herdr_program().map(|_| ask_herdr_twice()))
        }
    };
    (classify(front, herdr, title, agent_markers, terminal_apps, editor_apps), pane)
}

/// herdr's part in a dictation's start target (VERBA-97).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StartPane {
    /// No herdr in the app in front.
    NoHerdr,
    /// herdr's focused pane, agent or shell.
    Pane(String),
    /// herdr is there but cannot be asked (another session, no binary found):
    /// its pane is as unknown as a tab, so Enter is never pressed.
    Untracked,
    /// herdr gave no certain answer: nothing may be pasted.
    Unresolved,
}

/// `answer`: `None` without a herdr binary, `Some(None)` when it did not answer.
fn start_pane(answer: Option<Option<HerdrOutput>>) -> (Option<HerdrAgent>, StartPane) {
    let output = match answer {
        None => return (None, StartPane::Untracked),
        Some(None) => return (None, StartPane::Unresolved),
        Some(Some(output)) if no_server(&output) => return (None, StartPane::Untracked),
        Some(Some(output)) => output,
    };
    let snapshot: serde_json::Value = serde_json::from_str(&output.stdout).unwrap_or_default();
    let snapshot = &snapshot["result"]["snapshot"];
    let Some(pane) = focused_pane_id(snapshot) else {
        return (None, StartPane::Unresolved);
    };
    // By id: `focused` may be set once per tab, so on several agents.
    let agent = list_of(snapshot, "agents").iter().find(|a| text_of(a, "pane_id").as_ref() == Some(&pane)).and_then(herdr_agent);
    (agent, StartPane::Pane(pane))
}

/// Where herdr runs, seen from the app in front.
#[derive(Debug, PartialEq, Eq)]
enum HerdrHost {
    Nowhere,
    Here,
    /// Only in other terminal apps.
    Elsewhere,
    /// Not traceable to a terminal app (e.g. inside tmux).
    Unknown,
}

fn herdr_host(front: i32, terminal_apps: &[String]) -> HerdrHost {
    let others: Vec<i32> = objc2::rc::autoreleasepool(|_| {
        objc2_app_kit::NSWorkspace::sharedWorkspace()
            .runningApplications()
            .iter()
            .filter(|a| a.bundleIdentifier().is_some_and(|b| terminal_apps.contains(&b.to_string())))
            .map(|a| a.processIdentifier())
            .filter(|pid| *pid != front)
            .collect()
    });
    // All users: the chain from a shell to its terminal goes through root's `login`.
    match std::process::Command::new("/bin/ps").args(["-axo", "pid=,ppid=,ucomm="]).output() {
        Ok(out) if out.status.success() => {
            herdr_host_from_ps(&String::from_utf8_lossy(&out.stdout), std::process::id() as i32, front, &others)
        }
        _ => {
            eprintln!("[Verba] process list unavailable; assuming herdr may run in the terminal in front");
            HerdrHost::Unknown
        }
    }
}

/// `ps` lines `<pid> <ppid> <name>`.
fn herdr_host_from_ps(ps: &str, own_pid: i32, front: i32, other_terminals: &[i32]) -> HerdrHost {
    let mut parents = std::collections::HashMap::new();
    let mut clients = Vec::new();
    for line in ps.lines() {
        let mut fields = line.split_whitespace();
        let (Some(pid), Some(ppid)) = (
            fields.next().and_then(|f| f.parse::<i32>().ok()),
            fields.next().and_then(|f| f.parse::<i32>().ok()),
        ) else {
            continue;
        };
        parents.insert(pid, ppid);
        // Not Verba's own calls, nor a server left behind by its client.
        if fields.eq(["herdr"]) && ppid != own_pid && ppid != 1 {
            clients.push(pid);
        }
    }
    let runs_in = |client: i32, app: i32| {
        let mut pid = client;
        // Bounded: a reused pid could close a circle.
        for _ in 0..64 {
            if pid == app {
                return true;
            }
            match parents.get(&pid) {
                Some(&parent) => pid = parent,
                None => return false,
            }
        }
        false
    };
    if clients.is_empty() {
        HerdrHost::Nowhere
    } else if clients.iter().any(|c| runs_in(*c, front)) {
        HerdrHost::Here
    } else if clients.iter().all(|c| other_terminals.iter().any(|t| runs_in(*c, *t))) {
        HerdrHost::Elsewhere
    } else {
        HerdrHost::Unknown
    }
}

// ---- Template target (VERBA-88) ----

/// The surface plus what the automatic template choice needs
/// (`templateSelection.ts`): the frontmost app and, for an editor, the
/// extensions of the file names in its window title. The title itself stays
/// here and is never logged.
#[derive(serde::Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    #[serde(flatten)]
    surface: Surface,
    #[serde(skip_serializing_if = "Option::is_none")]
    bundle_id: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    file_exts: Vec<String>,
}

/// The extension (lower case) of a file name: `Foo.java` → `java`. `None` for
/// dotfiles (`.env`), names without one, and version numbers (`v1.2`).
fn file_extension(name: &str) -> Option<String> {
    let (stem, ext) = name.rsplit_once('.')?;
    let plausible = !stem.trim_matches('.').is_empty()
        && ext.len() <= 10
        && ext.starts_with(|c: char| c.is_ascii_alphabetic())
        && ext.chars().all(|c| c.is_ascii_alphanumeric());
    plausible.then(|| ext.to_ascii_lowercase())
}

/// The extensions of an editor window's file: the document (a path or
/// `file://` URL) settles it; otherwise one per part of the title (`file —
/// project`), the part with the file first. Only a part's last extension
/// counts, so `Node.js Notes.md` is Markdown.
fn file_extensions(title: Option<&str>, document: Option<&str>, project_first: bool) -> Vec<String> {
    if let Some(ext) = document.and_then(|d| d.rsplit('/').next()).and_then(file_extension) {
        return vec![ext];
    }
    let mut exts: Vec<String> = title
        .unwrap_or_default()
        .split(['—', '–', '|'])
        .flat_map(|part| part.split(" - "))
        .filter_map(|part| {
            part.split(|c: char| c.is_whitespace() || matches!(c, '/' | '\\' | ':' | '"' | '\'' | '(' | ')' | '[' | ']' | ',' | ';' | '*' | '●' | '•'))
                .filter_map(file_extension)
                .last()
        })
        .collect();
    if project_first {
        exts.reverse();
    }
    exts
}

/// Zed (also Preview/Nightly) titles its windows `project — file`; VS Code and
/// Cursor put the file first.
fn title_is_project_first(bundle_id: &str) -> bool {
    bundle_id.starts_with("dev.zed.Zed")
}

/// Logs the first editor window without a readable title or document, then
/// stays quiet: otherwise it looks the same as a file type without a template.
fn warn_editor_window_unreadable_once() {
    static WARNED: std::sync::Once = std::sync::Once::new();
    WARNED.call_once(|| {
        eprintln!(
            "[Verba] editor window title and document unreadable; template not chosen by file type. \
             Benign without an open window; if it persists, check the Accessibility permission."
        );
    });
}

/// The template target of `front` and herdr's focused pane. Under Secure Input
/// no editor window is read (the app alone may still decide). Blocking.
pub(crate) fn target_of(
    front: Option<FrontApp>,
    agent_markers: &[String],
    terminal_apps: &[String],
    editor_apps: &[String],
) -> (Target, StartPane) {
    let (surface, pane) = surface_of(front.clone(), agent_markers, terminal_apps, editor_apps);
    let file_exts = match &front {
        Some(f) if surface == Surface::Editor && !crate::paste::secure_event_input_enabled() => {
            let (title, document) = crate::context_hints::ax::window_labels(f.pid);
            if title.is_none() && document.is_none() {
                warn_editor_window_unreadable_once();
            }
            file_extensions(title.as_deref(), document.as_deref(), title_is_project_first(&f.bundle_id))
        }
        _ => Vec::new(),
    };
    (Target { surface, bundle_id: front.map(|f| f.bundle_id), file_exts }, pane)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn front(bundle: &str) -> Option<FrontApp> {
        Some(FrontApp { bundle_id: bundle.into(), pid: 1 })
    }

    #[test]
    fn editor_app_is_editor() {
        let s = classify(front("com.microsoft.VSCode"), None, None,
            &["claude".into()], &["com.apple.Terminal".into()], &["com.microsoft.VSCode".into()]);
        assert_eq!(s, Surface::Editor);
    }

    #[test]
    fn terminal_with_herdr_agent_is_agent() {
        let herdr = Some(HerdrAgent { agent: "claude".into(), status: Some("working".into()), pane_id: None, repo_root: None });
        let s = classify(front("com.apple.Terminal"), herdr, None,
            &["claude".into()], &["com.apple.Terminal".into()], &[]);
        assert_eq!(s, Surface::Agent { agent: "claude".into(), status: Some("working".into()), pane_id: None, cwd: None });
    }

    #[test]
    fn terminal_with_marker_in_title_is_agent() {
        let s = classify(front("com.apple.Terminal"), None, Some("~ — codex — 80x24".into()),
            &["codex".into()], &["com.apple.Terminal".into()], &[]);
        assert_eq!(s, Surface::Agent { agent: "codex".into(), status: None, pane_id: None, cwd: None });
    }

    #[test]
    fn marker_matching_is_case_insensitive_on_both_sides() {
        // Mixed-case marker vs. upper-case title: exercises the double `to_lowercase`.
        let s = classify(front("com.apple.Terminal"), None, Some("session: CLAUDE".into()),
            &["Claude".into()], &["com.apple.Terminal".into()], &[]);
        assert_eq!(s, Surface::Agent { agent: "Claude".into(), status: None, pane_id: None, cwd: None });
    }

    #[test]
    fn plain_terminal_is_generic() {
        let s = classify(front("com.apple.Terminal"), None, Some("~ — zsh".into()),
            &["claude".into()], &["com.apple.Terminal".into()], &[]);
        assert_eq!(s, Surface::Generic);
    }

    #[test]
    fn unknown_app_is_generic() {
        let s = classify(front("com.tinyspeck.slackmacgap"), None, None,
            &["claude".into()], &["com.apple.Terminal".into()], &["com.microsoft.VSCode".into()]);
        assert_eq!(s, Surface::Generic);
    }

    #[test]
    fn no_frontmost_app_is_generic() {
        let s = classify(None, None, None, &[], &[], &[]);
        assert_eq!(s, Surface::Generic);
    }

    #[test]
    fn the_file_type_comes_from_the_document_or_any_file_name_in_the_title() {
        let title = |t: &str| file_extensions(Some(t), None, false);
        for t in ["Foo.java — verba", "● Foo.java — verba", "verba — src/Foo.java", "Foo.java - verba - Visual Studio Code",
            "Foo.java (Working Tree) — verba", "My Foo.java — verba", "verba – Foo.java [main]", "Foo.JAVA"] {
            assert_eq!(title(t), ["java"], "{t}");
        }
        assert_eq!(title("Foo.test.ts — my.project"), ["ts", "project"], "in title order");
        for t in ["", "Welcome — verba", ".env — verba", "Release v1.2 — verba", "verba", "Makefile — verba", "wait... — x"] {
            assert!(title(t).is_empty(), "{t}");
        }
        assert_eq!(file_extensions(Some("Notes.md — x"), Some("file:///a%20b/Foo.java"), false), ["java"], "the document wins");
        assert_eq!(file_extensions(Some("Notes.md — x"), Some("file:///repo.git/verba"), false), ["md"], "a folder settles nothing");
    }

    #[test]
    fn a_dotted_word_or_project_name_does_not_hide_the_file() {
        assert_eq!(file_extensions(Some("Node.js Notes.md — verba"), None, false), ["md"], "a part's last extension");
        assert_eq!(file_extensions(Some("next.js — README.md"), None, true), ["md", "js"], "the file before the project");
        assert_eq!(file_extensions(Some("demo.java — Foo.ts ↗"), None, true), ["ts", "java"]);
        assert!(title_is_project_first("dev.zed.Zed") && title_is_project_first("dev.zed.Zed-Preview"));
        assert!(!title_is_project_first("com.microsoft.VSCode"));
    }

    #[test]
    fn a_target_is_the_surface_plus_app_and_file_type_on_the_wire() {
        let json = |t: Target| serde_json::to_value(t).unwrap();
        assert_eq!(
            json(Target { surface: Surface::Editor, bundle_id: Some("dev.zed.Zed".into()), file_exts: vec!["java".into()] }),
            serde_json::json!({ "class": "editor", "bundleId": "dev.zed.Zed", "fileExts": ["java"] })
        );
        assert_eq!(
            json(Target { surface: Surface::Generic, bundle_id: None, file_exts: vec![] }),
            serde_json::json!({ "class": "generic" })
        );
    }

    const SNAPSHOT: &str = r#"{"id":"cli:api:snapshot","result":{"snapshot":{"agents":[
        {"agent":"claude","agent_status":"idle","focused":false,"pane_id":"wP:p1"},
        {"agent":"codex","agent_status":"working","focused":true,"pane_id":"wP:p2"}
    ]}}}"#;

    #[test]
    fn returns_the_focused_agent() {
        let a = focused_herdr_agent_from_json(SNAPSHOT).expect("a focused agent");
        assert_eq!(a.agent, "codex");
        assert_eq!(a.status, Some("working".into()));
    }

    #[test]
    fn returns_none_when_no_pane_is_focused() {
        let json = r#"{"result":{"snapshot":{"agents":[{"agent":"claude","agent_status":"idle","focused":false}]}}}"#;
        assert!(focused_herdr_agent_from_json(json).is_none());
    }

    #[test]
    fn returns_none_on_garbage() {
        assert!(focused_herdr_agent_from_json("not json").is_none());
    }

    #[test]
    fn herdr_agent_takes_precedence_over_a_title_marker() {
        // Both a herdr agent and a marker-bearing title are present: herdr (tier 1)
        // wins and the title marker (tier 2) is never consulted.
        let herdr = Some(HerdrAgent { agent: "claude".into(), status: Some("working".into()), pane_id: None, repo_root: None });
        let s = classify(front("com.apple.Terminal"), herdr, Some("session: codex".into()),
            &["codex".into()], &["com.apple.Terminal".into()], &[]);
        assert_eq!(s, Surface::Agent { agent: "claude".into(), status: Some("working".into()), pane_id: None, cwd: None });
    }

    #[test]
    fn terminal_without_herdr_or_title_is_generic() {
        // Terminal in front, but no herdr agent and no window title at all → generic.
        let s = classify(front("com.apple.Terminal"), None, None,
            &["claude".into()], &["com.apple.Terminal".into()], &[]);
        assert_eq!(s, Surface::Generic);
    }

    #[test]
    fn missing_agent_status_is_none() {
        // A focused agent without an `agent_status` field is `None`, not the
        // literal string "unknown" — "field absent" and "status unknown" are
        // distinct facts.
        let json = r#"{"result":{"snapshot":{"agents":[{"agent":"claude","focused":true}]}}}"#;
        let a = focused_herdr_agent_from_json(json).expect("a focused agent");
        assert_eq!(a.agent, "claude");
        assert_eq!(a.status, None);
    }

    #[test]
    fn parses_pane_id_of_focused_agent() {
        let json = r#"{"result":{"snapshot":{"agents":[
            {"agent":"claude","focused":true,"agent_status":"working","pane_id":"wQ:p2"}
        ]}}}"#;
        let a = focused_herdr_agent_from_json(json).expect("a focused agent");
        assert_eq!(a.pane_id.as_deref(), Some("wQ:p2"));
    }

    #[test]
    fn agent_surface_carries_pane_id() {
        let herdr = Some(HerdrAgent { agent: "claude".into(), status: Some("working".into()), pane_id: Some("wQ:p2".into()), repo_root: None });
        let s = classify(front("com.apple.Terminal"), herdr, None,
            &["claude".into()], &["com.apple.Terminal".into()], &[]);
        assert_eq!(s, Surface::Agent { agent: "claude".into(), status: Some("working".into()), pane_id: Some("wQ:p2".into()), cwd: None });
    }

    #[test]
    fn agent_pane_uses_cwd_not_foreground() {
        // Agent-Pane: foreground_cwd zeigt oft auf einen MCP-Subprozess in fremdem
        // Repo — cwd ist der richtige Scope.
        let r = pane_repo_root(Some("claude"), Some("/repo/verba"), Some("/repo/content-hub/mcp-server"));
        assert_eq!(r.as_deref(), Some("/repo/verba"));
    }

    #[test]
    fn shell_pane_uses_foreground_cwd() {
        let r = pane_repo_root(None, Some("/repo/ratum"), Some("/repo/ratum/backend"));
        assert_eq!(r.as_deref(), Some("/repo/ratum/backend"));
    }

    #[test]
    fn shell_pane_without_foreground_falls_back_to_cwd() {
        let r = pane_repo_root(None, Some("/repo/ratum"), None);
        assert_eq!(r.as_deref(), Some("/repo/ratum"));
    }

    #[test]
    fn no_dirs_at_all_is_none() {
        assert_eq!(pane_repo_root(Some("claude"), None, None), None);
    }

    #[test]
    fn focused_agent_carries_repo_root_from_cwd() {
        let json = r#"{"result":{"snapshot":{"agents":[
            {"agent":"claude","focused":true,"pane_id":"wW:p1","cwd":"/repo/verba","foreground_cwd":"/repo/content-hub/mcp-server"}
        ]}}}"#;
        let a = focused_herdr_agent_from_json(json).expect("a focused agent");
        assert_eq!(a.repo_root.as_deref(), Some("/repo/verba"));
    }

    #[test]
    fn the_start_pane_is_compared_with_the_focused_one() {
        let snapshot = |focused: &str| format!(
            r#"{{"result":{{"snapshot":{{"focused_pane_id":"{focused}","panes":[{{"pane_id":"p1"}},{{"pane_id":"p2"}}],"agents":[{{"pane_id":"p1","agent":"claude"}}]}}}}}}"#
        );
        assert_eq!(pane_now_from_json(&snapshot("p1"), "p1"), PaneNow::Same);
        assert_eq!(pane_now_from_json(&snapshot("p2"), "p2"), PaneNow::SameWithoutAgent);
        assert_eq!(pane_now_from_json(&snapshot("p2"), "p1"), PaneNow::Other);
        assert_eq!(pane_now_from_json("", "p1"), PaneNow::Other, "no answer is no proof");
    }

    #[test]
    fn the_start_pane_is_never_guessed() {
        let answer = |stdout: &str| {
            let (agent, pane) = start_pane(Some(Some(HerdrOutput { stdout: stdout.into(), stderr: String::new() })));
            (agent.and_then(|a| a.pane_id), pane)
        };
        let snapshot = |focused: &str| format!(
            r#"{{"result":{{"snapshot":{{"focused_pane_id":"{focused}","agents":[{{"pane_id":"p1","agent":"claude","focused":true}}]}}}}}}"#
        );
        assert_eq!(answer(&snapshot("p1")), (Some("p1".into()), StartPane::Pane("p1".into())));
        assert_eq!(answer(&snapshot("p2")), (None, StartPane::Pane("p2".into())), "the agent of another tab");
        let two = r#"{"result":{"snapshot":{"focused_pane_id":"p2","agents":[
            {"pane_id":"p1","agent":"claude","focused":true},{"pane_id":"p2","agent":"codex","focused":true}]}}}"#;
        assert_eq!(answer(two), (Some("p2".into()), StartPane::Pane("p2".into())), "one focused agent per tab");
        assert_eq!(answer("{}"), (None, StartPane::Unresolved));
        assert_eq!(answer(r#"{"error":{"code":"server_not_running"}}"#), (None, StartPane::Untracked));
        assert_eq!(start_pane(Some(None)).1, StartPane::Unresolved, "timeout");
        assert_eq!(start_pane(None).1, StartPane::Untracked, "no binary");
    }

    #[test]
    fn herdr_belongs_to_the_terminal_it_descends_from() {
        // Ghostty (10) runs herdr behind login and zsh; iTerm is 20; Verba is 90.
        let ghostty = "10 1 ghostty\n11 10 login\n12 11 zsh\n13 12 herdr\n14 13 herdr\n20 1 iTerm2\n15 1 herdr-projects-m\n";
        assert_eq!(herdr_host_from_ps(ghostty, 90, 10, &[20]), HerdrHost::Here);
        assert_eq!(herdr_host_from_ps(ghostty, 90, 20, &[10]), HerdrHost::Elsewhere);
        let tmux = "20 1 iTerm2\n30 1 tmux\n31 30 zsh\n32 31 herdr\n";
        assert_eq!(herdr_host_from_ps(tmux, 90, 20, &[]), HerdrHost::Unknown);
        let leftovers = "20 1 iTerm2\n40 1 herdr\n41 90 herdr\n";
        assert_eq!(herdr_host_from_ps(leftovers, 90, 20, &[]), HerdrHost::Nowhere);
        assert_eq!(herdr_host_from_ps("5 6 zsh\n6 5 herdr\n", 90, 20, &[]), HerdrHost::Unknown, "a circle ends");
    }

    #[test]
    fn an_agent_counts_only_if_herdr_confirms_it() {
        let snapshot = r#"{"result":{"snapshot":{"agents":[{"pane_id":"p1","agent":"claude"}]}}}"#;
        assert!(agent_runs_from_json(snapshot, "p1"));
        assert!(!agent_runs_from_json(snapshot, "p2"));
        assert!(!agent_runs_from_json("", "p1"), "no answer is no confirmation");
        assert!(!agent_runs_from_json(r#"{"error":{"code":"x"}}"#, "p2"));
    }

    #[test]
    fn focused_pane_dir_covers_agent_and_shell_panes() {
        let snapshot = |focused: &str| format!(r#"{{"result":{{"snapshot":{{"focused_pane_id":{focused},
            "agents":[{{"agent":"claude","focused":false,"pane_id":"w1:p1","cwd":"/repo/verba","foreground_cwd":"/repo/mcp"}},
                {{"agent":null,"focused":false,"pane_id":"w4:p1","cwd":"/repo/verba","foreground_cwd":"/repo/mcp"}}],
            "panes":[
                {{"agent":"claude","focused":true,"pane_id":"w1:p1","cwd":"/repo/verba","foreground_cwd":"/repo/mcp"}},
                {{"agent":null,"focused":true,"pane_id":"w2:p1","cwd":"/home","foreground_cwd":"/repo/ratum"}},
                {{"focused":false,"pane_id":"w3:p1"}},
                {{"agent":null,"focused":false,"pane_id":"w4:p1","cwd":"/repo/verba","foreground_cwd":"/repo/mcp"}},
                {{"agent":null,"agent_session":{{"id":"s"}},"focused":false,"pane_id":"w6:p1","cwd":"/repo/verba","foreground_cwd":"/repo/mcp"}},
                {{"agent":null,"display_agent":"new-cli","focused":false,"pane_id":"w5:p1","cwd":"/repo/verba","foreground_cwd":"/repo/mcp"}}
            ]}}}}}}"#);
        let dir = |focused: &str| focused_pane_dir_from_json(&snapshot(focused));
        assert_eq!(dir("\"w1:p1\"").as_deref(), Some("/repo/verba"), "agent pane: cwd");
        assert_eq!(dir("\"w2:p1\"").as_deref(), Some("/repo/ratum"), "shell pane: foreground_cwd");
        assert_eq!(dir("\"w3:p1\""), None, "a pane without directories");
        assert_eq!(dir("\"w4:p1\"").as_deref(), Some("/repo/verba"), "listed as an agent without a name");
        assert_eq!(dir("\"w5:p1\"").as_deref(), Some("/repo/verba"), "agent known only by its display name");
        assert_eq!(dir("\"w6:p1\"").as_deref(), Some("/repo/verba"), "agent known only by its session");
        assert_eq!(dir("\"gone\""), None, "never another pane's repo");
        assert_eq!(dir("null"), None, "no id and two panes marked focused: not certain");
        // The shell pane stays no agent: template and delivery do not change.
        assert!(focused_herdr_agent_from_json(&snapshot("\"w2:p1\"")).is_none());
        // Without an id, one pane marked focused (listed twice) is certain.
        assert_eq!(focused_pane_dir_from_json(
            r#"{"result":{"snapshot":{"agents":[{"agent":"claude","focused":true,"pane_id":"w1:p1","cwd":"/repo/verba"}],
                "panes":[{"agent":"claude","focused":true,"pane_id":"w1:p1","cwd":"/repo/verba"}]}}}"#).as_deref(), Some("/repo/verba"));
    }

    #[test]
    fn only_a_missing_herdr_server_counts_as_no_herdr() {
        let pane = |stdout: &str, stderr: &str| herdr_pane_from_output(&HerdrOutput { stdout: stdout.into(), stderr: stderr.into() });
        // As printed by herdr 0.9.5: stdout stays empty.
        assert_eq!(pane("", "{\"id\":\"cli:api:snapshot\",\"error\":{\"code\":\"server_not_running\",\"message\":\"x\"}}\n"), HerdrPane::NoHerdr);
        let ok = r#"{"result":{"snapshot":{"focused_pane_id":"p","panes":[{"pane_id":"p","focused":true,"cwd":"/repo"}],"agents":[]}}}"#;
        assert_eq!(pane(ok, ""), HerdrPane::Dir("/repo".into()));
        for (out, err) in [("", ""), ("not json", ""), (r#"{"result":{"renamed":{}}}"#, ""), ("", r#"{"error":{"code":"protocol_mismatch"}}"#), ("", "panic")] {
            assert_eq!(pane(out, err), HerdrPane::Unresolved, "{out:?} {err:?}");
        }
    }

    #[test]
    fn the_window_stands_in_only_when_no_herdr_runs() {
        let no_server = || HerdrOutput { stderr: r#"{"error":{"code":"server_not_running"}}"#.into(), ..Default::default() };
        assert_eq!(decide_herdr_pane(Some(Some(no_server())), || false), HerdrPane::NoHerdr);
        assert_eq!(decide_herdr_pane(None, || false), HerdrPane::NoHerdr, "not installed");
        // `herdr --session x` / `--remote`: the default session has no server.
        assert_eq!(decide_herdr_pane(Some(Some(no_server())), || true), HerdrPane::Unresolved);
        assert_eq!(decide_herdr_pane(None, || true), HerdrPane::Unresolved, "installed elsewhere");
        assert_eq!(decide_herdr_pane(Some(None), || false), HerdrPane::Unresolved, "timeout");
        let ok = r#"{"result":{"snapshot":{"focused_pane_id":"p","panes":[{"pane_id":"p","cwd":"/repo"}]}}}"#;
        let answer = HerdrOutput { stdout: ok.into(), ..Default::default() };
        assert_eq!(decide_herdr_pane(Some(Some(answer)), || true), HerdrPane::Dir("/repo".into()));
    }

    #[test]
    fn herdr_processes_other_than_verbas_own_calls_count() {
        assert!(lists_herdr("    1 launchd\n  812 herdr           \n", 99));
        assert!(!lists_herdr("   99 herdr\n    1 herdr-helper\n    1 zsh\n", 99));
        assert!(!lists_herdr("", 99));
    }

    #[test]
    fn herdr_is_found_beyond_launchds_path() {
        let home = std::env::temp_dir().join(format!("verba-herdr-{}", std::process::id()));
        let bin = home.join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("herdr"), "").unwrap();
        // launchd's PATH may hold a literal, unexpanded `~`.
        let found = find_herdr("/usr/bin:/bin:~/.local/bin".as_ref(), Some(&home));
        std::fs::remove_dir_all(&home).unwrap();
        assert_eq!(found, Some(bin.join("herdr")));
    }

    #[test]
    fn agent_surface_carries_cwd_in_wire_json() {
        let herdr = Some(HerdrAgent { agent: "claude".into(), status: None, pane_id: Some("wW:p1".into()), repo_root: Some("/repo/verba".into()) });
        let s = classify(front("com.apple.Terminal"), herdr, None,
            &["claude".into()], &["com.apple.Terminal".into()], &[]);
        let json = serde_json::to_string(&s).unwrap();
        assert!(json.contains("\"cwd\":\"/repo/verba\""), "agent surface serializes cwd: {json}");
    }
}
