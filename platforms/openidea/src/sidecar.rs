//! The Node sidecar client: `src/server.ts` over a child's stdin/stdout, one JSON request per line.
//!
//! Same design as `Sidecar.kt` / `SidecarClient.kt` of the JetBrains plugin, with the differences the
//! OpenIDEA platform forces:
//!
//! - Every host call is synchronous and has a budget (5 s, or 60 s inside a task that keeps reporting),
//!   so a request is a loop that reads the child in short slices and, between slices, tells the task
//!   it is alive and asks whether the user cancelled. See [`Progress`].
//! - There is no reader thread. [`ChildTransport`] keeps a line buffer over `Child::poll` / `wait`.
//! - Everything that talks to the child sits behind [`Transport`], so the protocol logic (ids, stale
//!   replies, error replies, restart, the version handshake) is unit-tested with a fake and never
//!   needs a child.
//! - The platform reclaims an idle instance and kills its children. A `Sidecar` therefore starts its
//!   child lazily and starts it again whenever the old one is gone.

use openidea_plugin::host::Project;
use openidea_plugin::{Error, LogLevel, Task, host};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

/// The scanner bundles syntax and APIs that need this Node. An older Node starts and then fails in
/// a way that reads as a crash, so it is checked first (as in `Sidecar.kt`).
pub const MIN_NODE_MAJOR: u32 = 24;

/// How long one `read_line` blocks. Short enough to notice a cancel quickly, long enough not to spin.
const READ_SLICE_MS: u32 = 100;

/// `Sidecar.kt` allows 120 s for a request; a scan of a big monorepo on a cold cache is the slow case.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// How often a waiting request tells its task it is still alive (the platform renews the 60 s budget on
/// every `report` and `is_cancelled`, so this is only for the status text).
const REPORT_EVERY: Duration = Duration::from_secs(1);

/// Ask Node to honour `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` for `fetch` (Node 24, see `ProxyEnv.kt`).
///
/// OpenIDEA has no API that exposes the IDE's proxy settings, and a plugin's environment can only be
/// *added to*: a name the child already inherits makes `start` fail with an error naming it. So the
/// proxy variables themselves come from the inherited environment, and the one thing the plugin adds
/// is the switch that makes Node read them. It is passed only when absent: [`start_without_conflicts`]
/// drops any name the host reports as already set and starts again.
pub const PROXY_ENV: &[(&str, &str)] = &[("NODE_USE_ENV_PROXY", "1")];

// ---------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------

/// What kind of failure a caller has to treat differently.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FailureKind {
    /// The user cancelled the task. Control flow, not a failure.
    Cancelled,
    /// The project is in Restricted Mode: the platform refuses to run any program in it.
    Untrusted,
    /// A capability was refused.
    Denied,
    /// Nothing can be scanned until something outside the plugin changes: no usable Node, a scanner of
    /// the wrong version, a sidecar that keeps dying or does not answer.
    Unavailable,
    /// The sidecar answered this request with an error (a malformed manifest, say). Other requests may work.
    Request,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SidecarError {
    pub kind: FailureKind,
    pub message: String,
}

impl SidecarError {
    pub fn new(kind: FailureKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }

    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new(FailureKind::Unavailable, message)
    }

    pub fn cancelled() -> Self {
        Self::new(FailureKind::Cancelled, "Pkg Guard scan was cancelled.")
    }
}

impl std::fmt::Display for SidecarError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// True when a host error says the project is not trusted.
///
/// The SDK has no call that asks whether a project is trusted; the only signal is the refusal of a
/// call that needs trust (`Denied("project is not trusted")` in the SDK's own mock, `Restricted Mode`
/// in others). So the text is the contract, and it is matched loosely on purpose.
pub fn is_untrusted_message(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    lower.contains("not trusted")
        || lower.contains("untrusted")
        || lower.contains("restricted mode")
        || lower.contains("trust this")
        || lower.contains("trusted project")
}

/// Turns a refused host call into the error the user should see. `what` says what was being attempted.
pub fn from_host_error(what: &str, error: &Error) -> SidecarError {
    match error {
        Error::Cancelled => SidecarError::cancelled(),
        Error::Denied(capability) if is_untrusted_message(capability) => {
            SidecarError::new(FailureKind::Untrusted, capability.clone())
        }
        Error::Denied(capability) => SidecarError::new(
            FailureKind::Denied,
            format!(
                "{what}: the permission \"{capability}\" is not granted. Grant it in Settings › Plugins."
            ),
        ),
        other if is_untrusted_message(&other.to_string()) => {
            SidecarError::new(FailureKind::Untrusted, other.to_string())
        }
        other => SidecarError::unavailable(format!("{what}: {other}")),
    }
}

// ---------------------------------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------------------------------

/// What a waiting request needs from the task it runs in. A trait so tests need no host task.
pub trait Progress {
    /// Shows `message` and renews the call's time budget.
    fn tick(&self, message: &str);
    /// True once the user cancelled. Also renews the budget.
    fn is_cancelled(&self) -> bool;
}

impl Progress for Task {
    /// Deliberately silent. `Task::report` would replace the batch's `done / total` and "Scanning <folder>" with
    /// `0, None`; and `is_cancelled` (asked on every slice) already renews the 60 s budget, so a tick has
    /// nothing left to do on a real task.
    fn tick(&self, _message: &str) {}

    fn is_cancelled(&self) -> bool {
        Task::is_cancelled(self)
    }
}

// ---------------------------------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportError {
    /// The child is gone (exited, or its stdin is closed). Worth one restart.
    Closed,
    /// The user cancelled the task the call ran in. Control flow, not a failure.
    Cancelled,
    Failed(String),
}

/// A poll/wait error that means the child is gone for good: the host stops a child whose total output went
/// over the `start_stream` ceiling (`process stdout exceeded N MiB limit`). The next call starts a new one.
pub fn is_output_overflow(error: &Error) -> bool {
    matches!(error, Error::Failed(m) if m.contains("exceeded") && m.contains("limit"))
}

/// A write error that means the child ended or its stdin is closed (`the process already ended`,
/// `its stdin is closed`). Any other write error (a timeout, a cancel) says nothing about the child.
pub fn is_input_closed(error: &Error) -> bool {
    match error {
        Error::Failed(m) | Error::Invalid(m) => {
            let m = m.to_ascii_lowercase();
            m.contains("ended") || m.contains("closed")
        }
        _ => false,
    }
}

fn read_error(error: Error) -> TransportError {
    match error {
        Error::Cancelled => TransportError::Cancelled,
        e if is_output_overflow(&e) => TransportError::Closed,
        e => TransportError::Failed(e.to_string()),
    }
}

/// A line-oriented channel to the sidecar.
pub trait Transport {
    fn send_line(&mut self, line: &str) -> Result<(), TransportError>;
    /// The next complete stdout line, or `None` when none arrived within `timeout_ms`.
    fn read_line(&mut self, timeout_ms: u32) -> Result<Option<String>, TransportError>;
    fn kill(&mut self);
    /// True when the child has printed so much that the host will soon end it. It is replaced between requests.
    fn is_worn(&self) -> bool {
        false
    }
}

/// Splits a byte-stream of text chunks into lines. The platform's `Child::poll` returns raw chunks,
/// so a line (or a reply) can arrive in pieces, and several lines can arrive at once.
#[derive(Default)]
pub struct LineBuffer {
    pending: String,
}

impl LineBuffer {
    pub fn push(&mut self, chunk: &str) {
        self.pending.push_str(chunk);
    }

    /// The next complete line without its `\n` / `\r\n`.
    pub fn next_line(&mut self) -> Option<String> {
        let at = self.pending.find('\n')?;
        let line: String = self.pending.drain(..=at).collect();
        Some(line.trim_end_matches(['\n', '\r']).to_owned())
    }

    /// What is left without a line end (the last, unterminated line of a process that exited).
    pub fn take_rest(&mut self) -> Option<String> {
        let rest = std::mem::take(&mut self.pending);
        let rest = rest.trim_end_matches(['\n', '\r']);
        (!rest.is_empty()).then(|| rest.to_owned())
    }
}

/// The part of `host::Child` that [`ChildTransport`] uses, so its line logic can be driven by a script.
pub trait ChunkSource {
    /// What the child printed since the last read; never blocks.
    fn poll(&mut self, max_bytes: u32) -> Result<host::Chunk, Error>;
    /// Like `poll`, but blocks up to `timeout_ms` first.
    fn wait(&mut self, timeout_ms: u32) -> Result<host::Chunk, Error>;
    fn write(&mut self, text: &str) -> Result<(), Error>;
    fn kill(&mut self);
}

impl ChunkSource for host::Child {
    fn poll(&mut self, max_bytes: u32) -> Result<host::Chunk, Error> {
        host::Child::poll(self, max_bytes)
    }

    fn wait(&mut self, timeout_ms: u32) -> Result<host::Chunk, Error> {
        host::Child::wait(self, timeout_ms)
    }

    fn write(&mut self, text: &str) -> Result<(), Error> {
        host::Child::write(self, text)
    }

    fn kill(&mut self) {
        let _ = host::Child::kill(self);
    }
}

/// Largest read of one `poll`. The platform caps a chunk at 1 MiB per stream; a scan reply is far
/// bigger than a typical chunk, so ask for the most it gives.
const POLL_BYTES: u32 = 1 << 20;

/// [`Transport`] over a running child.
///
/// `Child::wait(timeout)` waits for the child to *end*, not for output, so on a long-lived sidecar
/// it always blocks the whole timeout. That is fine as an idle sleep but bad as the only read, so a
/// read first takes what is already there with `poll` and sleeps in `wait` only when there was nothing.
pub struct ChildTransport<S: ChunkSource = host::Child> {
    source: S,
    stdout: LineBuffer,
    stderr: LineBuffer,
    /// Set by the chunk that carried the child's exit status (the last chunk it will ever return).
    exit: Option<i32>,
    /// Bytes read from the child so far (against the host's lifetime ceiling).
    printed: u64,
    recycle_after: u64,
}

impl<S: ChunkSource> ChildTransport<S> {
    pub fn new(source: S) -> Self {
        Self {
            printed: 0,
            recycle_after: RECYCLE_AFTER_BYTES,
            source,
            stdout: LineBuffer::default(),
            stderr: LineBuffer::default(),
            exit: None,
        }
    }

    /// Takes a chunk in: stdout into the line buffer, stderr straight to the log (it is diagnostics,
    /// never protocol: anything on stdout that is not a reply line would corrupt the stream).
    fn absorb(&mut self, chunk: host::Chunk) {
        self.printed += (chunk.stdout.len() + chunk.stderr.len()) as u64;
        self.stdout.push(&chunk.stdout);
        self.stderr.push(&chunk.stderr);
        while let Some(line) = self.stderr.next_line() {
            host::log(LogLevel::Warn, &format!("sidecar: {line}"));
        }
        if let Some(status) = chunk.status {
            if let Some(rest) = self.stderr.take_rest() {
                host::log(LogLevel::Warn, &format!("sidecar: {rest}"));
            }
            host::log(
                LogLevel::Warn,
                &format!("the Pkg Guard sidecar exited with status {status}"),
            );
            self.exit = Some(status);
        }
    }
}

impl<S: ChunkSource> ChildTransport<S> {
    /// A complete stdout line already buffered; after the child's exit, its last unterminated one, then `Closed`.
    fn ready_line(&mut self) -> Result<Option<String>, TransportError> {
        if let Some(line) = self.stdout.next_line() {
            return Ok(Some(line));
        }
        if self.exit.is_some() {
            return match self.stdout.take_rest() {
                Some(rest) => Ok(Some(rest)),
                None => Err(TransportError::Closed),
            };
        }
        Ok(None)
    }
}

impl<S: ChunkSource> Transport for ChildTransport<S> {
    fn send_line(&mut self, line: &str) -> Result<(), TransportError> {
        if self.exit.is_some() {
            return Err(TransportError::Closed);
        }
        let mut text = String::with_capacity(line.len() + 1);
        text.push_str(line);
        text.push('\n');
        // Only "ended" / "input closed" says the child is gone; a cancel or a timeout says nothing about it.
        self.source.write(&text).map_err(|e| match e {
            Error::Cancelled => TransportError::Cancelled,
            e if is_input_closed(&e) => TransportError::Closed,
            e => TransportError::Failed(e.to_string()),
        })
    }

    /// At most one absorbed chunk per call, so the caller (which checks cancellation, renews the budget and
    /// enforces its timeout between calls) regains control even while stderr spams or a huge reply line
    /// streams in pieces: `Ok(None)` means "no complete line yet", not "nothing arrived".
    fn read_line(&mut self, timeout_ms: u32) -> Result<Option<String>, TransportError> {
        if let Some(line) = self.ready_line()? {
            return Ok(Some(line));
        }
        let mut chunk = self.source.poll(POLL_BYTES).map_err(read_error)?;
        let empty = chunk.stdout.is_empty() && chunk.stderr.is_empty() && chunk.status.is_none();
        if empty {
            chunk = self.source.wait(timeout_ms).map_err(read_error)?;
        }
        self.absorb(chunk);
        self.ready_line()
    }

    fn kill(&mut self) {
        self.source.kill();
    }

    fn is_worn(&self) -> bool {
        self.printed >= self.recycle_after
    }
}

// ---------------------------------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
enum VersionState {
    /// The running child has not been asked yet.
    Unchecked,
    Checked,
}

type TransportFactory<T> = Box<dyn FnMut() -> Result<T, SidecarError>>;
type NodeCheck = Box<dyn FnMut() -> Result<u32, SidecarError>>;

/// Why one attempt at a request ended.
enum Attempt {
    /// The child went away. The caller may restart it and try again once.
    Closed(String),
    Failed(SidecarError),
    /// The transport itself misbehaved (a read or write error that is neither "gone" nor a cancel). It is
    /// dropped, so the next call starts a new child instead of reusing a channel in an unknown state.
    Broken(SidecarError),
}

/// JSON-RPC client of the sidecar. `T` is a real child in production and a fake in tests.
pub struct Sidecar<T: Transport> {
    transport: Option<T>,
    factory: TransportFactory<T>,
    node_check: NodeCheck,
    node_ok: bool,
    next_id: u64,
    plugin_version: String,
    version_state: VersionState,
    /// The version mismatch, once found. Sticky: it survives restarts, because a restart starts the same
    /// script again, and every later call fails with it at once instead of asking the sidecar.
    version_problem: Option<SidecarError>,
    timeout: Duration,
}

impl<T: Transport> Sidecar<T> {
    pub fn new(
        plugin_version: impl Into<String>,
        factory: TransportFactory<T>,
        node_check: NodeCheck,
    ) -> Self {
        Self {
            transport: None,
            factory,
            node_check,
            node_ok: false,
            next_id: 1,
            plugin_version: plugin_version.into(),
            version_state: VersionState::Unchecked,
            version_problem: None,
            timeout: REQUEST_TIMEOUT,
        }
    }

    /// How long a request waits for its reply. Tests shorten it.
    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    /// Drops the current child so the next call starts a new one (which is asked for its version again).
    ///
    /// Node is probed again too: whatever made the child go away (an upgrade, a version manager) may have changed it.
    pub fn restart(&mut self) {
        self.drop_transport();
        self.node_ok = false;
    }

    fn drop_transport(&mut self) {
        if let Some(mut transport) = self.transport.take() {
            transport.kill();
        }
        self.version_state = VersionState::Unchecked;
    }

    /// True while a child is running. A child only exists once the host's trust check let it start, so this is
    /// also what the scan settings' `trusted` is derived from; there is no way to pass it as a literal.
    pub fn trusted(&self) -> bool {
        self.transport.is_some()
    }

    pub fn is_running(&self) -> bool {
        self.transport.is_some()
    }

    /// Sends one request and waits for its reply, restarting the sidecar once if it turns out to be gone.
    ///
    /// The retry covers the whole call including the version handshake: a new child must prove it is the
    /// right version before it is trusted with the request.
    pub fn call(
        &mut self,
        method: &str,
        params: Value,
        progress: &dyn Progress,
    ) -> Result<Value, SidecarError> {
        self.call_with(method, &|_| params.clone(), progress)
    }

    /// Like [`call`](Self::call), with the params built once the child is running, from [`trusted`](Self::trusted).
    pub fn call_with(
        &mut self,
        method: &str,
        params: &dyn Fn(bool) -> Value,
        progress: &dyn Progress,
    ) -> Result<Value, SidecarError> {
        let mut attempt = 0;
        loop {
            attempt += 1;
            match self.call_once(method, params, progress) {
                Ok(value) => return Ok(value),
                Err(Attempt::Closed(message)) if attempt == 1 => {
                    host::log(
                        LogLevel::Warn,
                        &format!("restarting the Pkg Guard sidecar: {message}"),
                    );
                    self.restart();
                }
                Err(Attempt::Closed(message)) => return Err(SidecarError::unavailable(message)),
                Err(Attempt::Failed(error)) => return Err(error),
                Err(Attempt::Broken(error)) => {
                    self.drop_transport();
                    return Err(error);
                }
            }
        }
    }

    fn call_once(
        &mut self,
        method: &str,
        params: &dyn Fn(bool) -> Value,
        progress: &dyn Progress,
    ) -> Result<Value, Attempt> {
        if let Some(problem) = &self.version_problem {
            return Err(Attempt::Failed(problem.clone()));
        }
        self.ensure_transport(progress).map_err(Attempt::Failed)?;
        self.ensure_version(progress)?;
        let params = params(self.trusted());
        self.request(method, params, progress)
    }

    fn ensure_node(&mut self) -> Result<(), SidecarError> {
        if self.node_ok {
            return Ok(());
        }
        let major = (self.node_check)()?;
        if major < MIN_NODE_MAJOR {
            return Err(SidecarError::unavailable(format!(
                "Pkg Guard needs Node.js {MIN_NODE_MAJOR} or newer, but Node is version {major}. Install a newer Node, or choose a Node in Settings › Plugins."
            )));
        }
        self.node_ok = true;
        Ok(())
    }

    fn ensure_transport(&mut self, progress: &dyn Progress) -> Result<(), SidecarError> {
        if self.transport.as_ref().is_some_and(Transport::is_worn) {
            self.drop_transport();
        }
        if self.transport.is_some() {
            return Ok(());
        }
        if progress.is_cancelled() {
            return Err(SidecarError::cancelled());
        }
        progress.tick("Pkg Guard: starting the scanner");
        self.ensure_node()?;
        self.transport = Some((self.factory)()?);
        self.version_state = VersionState::Unchecked;
        Ok(())
    }

    /// Checks, once per child, that the sidecar is the same version as the plugin. A stale script fails here with a
    /// message that says what to do, instead of answering with the wrong results (`Sidecar.checkSidecarVersion`).
    fn ensure_version(&mut self, progress: &dyn Progress) -> Result<(), Attempt> {
        if self.version_state == VersionState::Checked {
            return Ok(());
        }
        let reply = self.request("version", Value::Null, progress)?;
        let reported = reply.as_str().ok_or_else(|| {
            Attempt::Failed(SidecarError::unavailable(
                "The Pkg Guard scanner returned an invalid version.",
            ))
        })?;
        if reported != self.plugin_version {
            let problem = SidecarError::unavailable(format!(
                "Pkg Guard's scanner is version {reported} but the plugin is {}. Reinstall or update Pkg Guard in Settings › Plugins, then restart the IDE to load the matching scanner.",
                self.plugin_version
            ));
            self.version_problem = Some(problem.clone());
            // The mismatching child is useless: it would only be asked again.
            self.drop_transport();
            return Err(Attempt::Failed(problem));
        }
        self.version_state = VersionState::Checked;
        Ok(())
    }

    fn request(
        &mut self,
        method: &str,
        params: Value,
        progress: &dyn Progress,
    ) -> Result<Value, Attempt> {
        let id = self.next_id;
        self.next_id += 1;
        let line = json!({"id": id, "method": method, "params": params}).to_string();
        let timeout = self.timeout;
        let transport = self.transport.as_mut().expect("ensure_transport ran");
        match transport.send_line(&line) {
            Ok(()) => {}
            Err(TransportError::Closed) => {
                return Err(Attempt::Closed(
                    "The Pkg Guard scanner closed its input.".into(),
                ));
            }
            Err(TransportError::Cancelled) => {
                return Err(Attempt::Failed(SidecarError::cancelled()));
            }
            Err(TransportError::Failed(message)) => {
                return Err(Attempt::Broken(SidecarError::unavailable(format!(
                    "Could not send to the Pkg Guard scanner: {message}"
                ))));
            }
        }
        let started = Instant::now();
        let mut last_report = Instant::now();
        loop {
            if progress.is_cancelled() {
                // The reply, if it ever comes, carries an id nobody waits for and is skipped by the next request.
                return Err(Attempt::Failed(SidecarError::cancelled()));
            }
            if last_report.elapsed() >= REPORT_EVERY {
                progress.tick(&format!(
                    "Pkg Guard: waiting for the scanner ({}s)",
                    started.elapsed().as_secs()
                ));
                last_report = Instant::now();
            }
            if started.elapsed() > timeout {
                return Err(Attempt::Failed(SidecarError::unavailable(format!(
                    "The Pkg Guard scanner did not answer \"{method}\" within {}s. This is usually a slow or blocked network; the next scan tries again.",
                    timeout.as_secs()
                ))));
            }
            let line = match transport.read_line(READ_SLICE_MS) {
                Ok(Some(line)) => line,
                Ok(None) => continue,
                Err(TransportError::Closed) => {
                    return Err(Attempt::Closed(
                        "The Pkg Guard scanner exited before answering.".into(),
                    ));
                }
                Err(TransportError::Cancelled) => {
                    return Err(Attempt::Failed(SidecarError::cancelled()));
                }
                Err(TransportError::Failed(message)) => {
                    return Err(Attempt::Broken(SidecarError::unavailable(format!(
                        "Could not read from the Pkg Guard scanner: {message}"
                    ))));
                }
            };
            if line.trim().is_empty() {
                continue;
            }
            let reply: Value = match serde_json::from_str(&line) {
                Ok(value) => value,
                Err(error) => {
                    host::log(
                        LogLevel::Warn,
                        &format!("bad sidecar line: {line}: {error}"),
                    );
                    continue;
                }
            };
            match reply.get("id").and_then(Value::as_u64) {
                Some(reply_id) if reply_id == id => {}
                // A reply to a request that was cancelled or timed out, or one with no id.
                _ => continue,
            }
            if let Some(error) = reply.get("error") {
                let message = match error {
                    Value::String(text) => text.clone(),
                    other => other.to_string(),
                };
                return Err(Attempt::Failed(SidecarError::new(
                    FailureKind::Request,
                    message,
                )));
            }
            // `{"id":n}` alone is a `null` result, as `SidecarClient.kt` reads it.
            return Ok(reply.get("result").cloned().unwrap_or(Value::Null));
        }
    }
}

// ---------------------------------------------------------------------------------------------------
// Starting Node
// ---------------------------------------------------------------------------------------------------

/// Major version in the output of `node --version` (`v24.1.0` gives 24). The first line that parses
/// wins, so a version manager that prints a notice first does not matter.
pub fn parse_node_major(output: &str) -> Option<u32> {
    output.lines().find_map(|line| {
        let line = line.trim();
        let rest = line.strip_prefix('v').unwrap_or(line);
        rest.split('.').next()?.parse().ok()
    })
}

/// Runs `node --version` in `project`. This is also the first process call of a project, so Restricted Mode shows
/// up here, before anything is started.
///
/// An empty stdin gives a version manager's prompt (`nvm`, `asdf` shims that ask to install) its end-of-file at
/// once, and the output is bounded. The SDK has no wall-clock limit for a captured run: the call's own budget
/// (5 s in an event or command, 60 s in a task) kills it.
pub fn probe_node(project: &Project) -> Result<u32, SidecarError> {
    let command = host::Command::new("node").arg("--version");
    let options = host::ProcessOptions {
        max_output_bytes: Some(1 << 20),
        buffer_bytes: None,
    };
    let output = host::run_captured(&command, Some(project), Some(""), Some(options))
        .map_err(|e| from_host_error("Could not start Node.js", &e))?;
    let text = |s: &str| s.trim().chars().take(200).collect::<String>();
    if output.status != Some(0) {
        return Err(SidecarError::unavailable(format!(
            "Could not start Node.js: \"node --version\" failed (exit {:?}): {}. Install Node {MIN_NODE_MAJOR}+ or choose a Node in Settings › Plugins.",
            output.status,
            text(&output.stderr)
        )));
    }
    parse_node_major(&output.stdout).ok_or_else(|| {
        SidecarError::unavailable(format!(
            "Could not start Node.js: \"node --version\" did not print a version: {}. Install Node {MIN_NODE_MAJOR}+ or choose a Node in Settings › Plugins.",
            text(&output.stdout)
        ))
    })
}

/// Starts a program with `extra` environment variables, dropping every one the host says is already set.
///
/// The host refuses to replace an inherited variable and names it in the error. That error is how the
/// plugin learns what is set, since the SDK has no way to read the environment. A variable the user
/// already chose therefore always wins, as `ProxyEnv.kt` intends. An error that names none of the
/// variables is a different problem and is returned.
pub fn start_without_conflicts<R>(
    extra: &[(&'static str, &'static str)],
    mut start: impl FnMut(&[(&'static str, &'static str)]) -> Result<R, Error>,
) -> Result<R, Error> {
    let mut extra = extra.to_vec();
    loop {
        match start(&extra) {
            Ok(started) => return Ok(started),
            Err(error) => {
                let message = error.to_string();
                let before = extra.len();
                let message = message.to_ascii_lowercase();
                extra.retain(|(name, _)| !message.contains(&name.to_ascii_lowercase()));
                if extra.len() == before {
                    return Err(error);
                }
            }
        }
    }
}

/// `dir` + `name` with the separator the directory already uses (the host reports native paths).
pub fn join(dir: &str, name: &str) -> String {
    let separator = if dir.contains('\\') && !dir.contains('/') {
        '\\'
    } else {
        '/'
    };
    format!("{}{separator}{name}", dir.trim_end_matches(['/', '\\']))
}

/// Puts the bundled scanner at `<plugin dir>/server-<version>.js` and returns that path.
///
/// `host::fs::write_file` replaces a file in one step (a reader never sees half of it), which is the
/// atomic write a second window starting at the same moment needs. The version is in the name, so a newer
/// plugin never overwrites the script an older one still has running. When the file already holds exactly
/// this script it is left alone: on Windows a running script cannot be replaced.
pub fn install_script(plugin_version: &str, server_js: &str) -> Result<String, SidecarError> {
    let dir = host::fs::plugin_dir()
        .map_err(|e| from_host_error("Could not find the plugin's data directory", &e))?;
    let target = join(&dir, &format!("server-{plugin_version}.js"));
    if host::fs::read_file(&target).is_ok_and(|existing| existing == server_js) {
        return Ok(target);
    }
    host::fs::write_file(&target, server_js)
        .map_err(|e| from_host_error(&format!("Could not write {target}"), &e))?;
    Ok(target)
}

/// In-flight buffer per stream of `start_stream` (its maximum). A reply bigger than this is still read whole:
/// the child blocks on its pipe until the plugin has polled, so nothing is dropped.
const STREAM_BUFFER_BYTES: u32 = 4 << 20;
/// Lifetime output ceiling of one child (the maximum the host allows). Over it the host kills the child.
const STREAM_MAX_OUTPUT_BYTES: u32 = 128 << 20;
/// A child that printed this much is replaced before its next request, well before the ceiling kills it mid-reply.
const RECYCLE_AFTER_BYTES: u64 = 96 << 20;

/// The `Project` a sidecar for `root` has to be started with: the invoking window's, so the host's trust check
/// (made at process start only) applies to the project the sidecar will scan.
fn project_for(root: &str) -> Result<Project, SidecarError> {
    host::invoking_project()
        .filter(|p| {
            p.root()
                .is_ok_and(|r| crate::paths::key(&r) == crate::paths::key(root))
        })
        .ok_or_else(|| {
            SidecarError::unavailable(format!(
                "Pkg Guard can only start its scanner from a call of the window that has {root} open."
            ))
        })
}

/// Writes the scanner and starts `node <path>` in `project`.
///
/// `start_stream` and not `start`: `start` keeps only the last 1 MiB of output nobody has polled yet, so a
/// scan reply over 1 MiB would lose its head. A streamed child is lossless (the child waits when the buffer
/// is full). The host fails the poll that crosses the total ceiling, which [`read_error`] reads as "gone".
pub fn spawn_node(
    plugin_version: &str,
    server_js: &str,
    project: &Project,
) -> Result<ChildTransport, SidecarError> {
    let path = install_script(plugin_version, server_js)?;
    let options = host::ProcessOptions {
        max_output_bytes: Some(STREAM_MAX_OUTPUT_BYTES),
        buffer_bytes: Some(STREAM_BUFFER_BYTES),
    };
    let child = start_without_conflicts(PROXY_ENV, |extra| {
        let mut command = host::Command::new("node").arg(&path);
        for (name, value) in extra {
            command = command.env(name, value);
        }
        host::start_stream(&command, Some(project), Some(options))
    })
    .map_err(|e| {
        let error = from_host_error("Could not start Node.js", &e);
        if error.kind == FailureKind::Unavailable {
            // A Node that was upgraded in place has a new content hash, and the platform refuses it until it is approved again.
            return SidecarError::unavailable(format!(
                "{} If Node was upgraded, approve it again, or choose another Node, in Settings › Plugins.",
                error.message
            ));
        }
        error
    })?;
    Ok(ChildTransport::new(child))
}

/// A sidecar for the project at `root`: Node is probed in it and the scanner started with it.
pub fn production(
    root: &str,
    plugin_version: &'static str,
    server_js: &'static str,
) -> Sidecar<ChildTransport> {
    let (start_root, probe_root) = (root.to_owned(), root.to_owned());
    Sidecar::new(
        plugin_version,
        Box::new(move || spawn_node(plugin_version, server_js, &project_for(&start_root)?)),
        Box::new(move || probe_node(&project_for(&probe_root)?)),
    )
}

/// Most sidecars kept at once. The host allows 8 children per plugin; two stay free for a replacement that
/// starts before the evicted one is reaped.
pub const MAX_SIDECARS: usize = 6;

type SidecarMaker<T> = Box<dyn FnMut(&str) -> Sidecar<T>>;

/// One sidecar per project root, least recently used evicted (killed) first.
///
/// A child is started *with* its project, and the host checks that project's trust only at process start. One
/// shared child would therefore let an untrusted project be scanned through a child a trusted window started.
/// A request for a root only ever reaches that root's own child.
pub struct Pool<T: Transport> {
    make: SidecarMaker<T>,
    /// Oldest use first: `(path key of the root, sidecar)`.
    entries: Vec<(String, Sidecar<T>)>,
    cap: usize,
}

impl<T: Transport> Pool<T> {
    pub fn new(make: SidecarMaker<T>) -> Self {
        Self {
            make,
            entries: Vec::new(),
            cap: MAX_SIDECARS,
        }
    }

    pub fn with_cap(mut self, cap: usize) -> Self {
        self.cap = cap.max(1);
        self
    }

    /// The sidecar of `root` (made if needed), now the most recently used.
    pub fn sidecar(&mut self, root: &str) -> &mut Sidecar<T> {
        let key = crate::paths::key(root);
        let at = match self.entries.iter().position(|(k, _)| *k == key) {
            Some(at) => at,
            None => {
                let made = (self.make)(root);
                self.entries.push((key.clone(), made));
                self.entries.len() - 1
            }
        };
        let entry = self.entries.remove(at);
        self.entries.push(entry);
        while self.entries.len() > self.cap {
            let (_, mut evicted) = self.entries.remove(0);
            evicted.restart();
        }
        &mut self.entries.last_mut().expect("just pushed").1
    }

    /// Calls `f` on the sidecar of `root` when it has a running child; a root with none (never started, or
    /// reclaimed) has nothing to call. Other projects' sidecars are never touched, so a dead child of a closed
    /// project cannot make a call for this one fail.
    pub fn with_running(
        &mut self,
        root: &str,
        f: impl FnOnce(&mut Sidecar<T>) -> Result<(), SidecarError>,
    ) -> Result<(), SidecarError> {
        let key = crate::paths::key(root);
        match self.entries.iter_mut().find(|(k, _)| *k == key) {
            Some((_, sidecar)) if sidecar.is_running() => f(sidecar),
            _ => Ok(()),
        }
    }

    pub fn roots(&self) -> Vec<String> {
        self.entries.iter().map(|(k, _)| k.clone()).collect()
    }

    pub fn running(&self) -> impl Iterator<Item = &str> {
        self.entries
            .iter()
            .filter(|(_, s)| s.is_running())
            .map(|(k, _)| k.as_str())
    }

    /// Takes the sidecar of `root` out of the pool and kills its child.
    pub fn discard(&mut self, root: &str) {
        let key = crate::paths::key(root);
        if let Some(at) = self.entries.iter().position(|(k, _)| *k == key) {
            self.entries.remove(at).1.restart();
        }
    }
}

// ---------------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------------

/// A scripted [`Transport`] shared with the scan tests.
#[cfg(test)]
pub mod fake {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;
    use std::rc::Rc;

    /// What a test controls and inspects, shared with the transports the factory hands out.
    #[derive(Clone)]
    pub struct Shared {
        /// The client logs through the host, so a mock must be installed while it runs.
        _host: Rc<openidea_plugin::mock::MockHost>,
        pub sent: Rc<RefCell<Vec<String>>>,
        /// Lines (or errors) the next `read_line` calls return, oldest first. When empty: no line arrived.
        pub replies: Rc<RefCell<VecDeque<Result<String, TransportError>>>>,
        pub starts: Rc<Cell<u32>>,
        pub killed: Rc<Cell<u32>>,
        pub node_checks: Rc<Cell<u32>>,
        /// Fail `send_line` with this, once.
        pub send_error: Rc<RefCell<Option<TransportError>>>,
    }

    impl Shared {
        pub fn new() -> Self {
            Self {
                _host: Rc::new(openidea_plugin::mock::MockHost::install()),
                sent: Rc::default(),
                replies: Rc::default(),
                starts: Rc::default(),
                killed: Rc::default(),
                node_checks: Rc::default(),
                send_error: Rc::default(),
            }
        }

        pub fn reply(&self, value: Value) {
            self.replies.borrow_mut().push_back(Ok(value.to_string()));
        }

        pub fn raw(&self, line: &str) {
            self.replies.borrow_mut().push_back(Ok(line.to_owned()));
        }

        pub fn closed(&self) {
            self.replies
                .borrow_mut()
                .push_back(Err(TransportError::Closed));
        }

        /// The requests sent so far, parsed.
        pub fn requests(&self) -> Vec<Value> {
            self.sent
                .borrow()
                .iter()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }

        pub fn methods(&self) -> Vec<String> {
            self.requests()
                .iter()
                .map(|r| r["method"].as_str().unwrap().to_owned())
                .collect()
        }
    }

    pub struct Fake {
        pub shared: Shared,
    }

    impl Transport for Fake {
        fn send_line(&mut self, line: &str) -> Result<(), TransportError> {
            if let Some(error) = self.shared.send_error.borrow_mut().take() {
                return Err(error);
            }
            self.shared.sent.borrow_mut().push(line.to_owned());
            Ok(())
        }

        fn read_line(&mut self, _timeout_ms: u32) -> Result<Option<String>, TransportError> {
            match self.shared.replies.borrow_mut().pop_front() {
                Some(reply) => reply.map(Some),
                None => Ok(None),
            }
        }

        fn kill(&mut self) {
            self.shared.killed.set(self.shared.killed.get() + 1);
        }
    }

    impl Default for Shared {
        fn default() -> Self {
            Self::new()
        }
    }

    /// A `Sidecar<Fake>` whose Node reports `node_major`.
    pub fn sidecar_with_node(version: &str, node_major: u32) -> (Sidecar<Fake>, Shared) {
        let shared = Shared::new();
        let factory_shared = shared.clone();
        let check_shared = shared.clone();
        let client = Sidecar::new(
            version,
            Box::new(move || {
                factory_shared.starts.set(factory_shared.starts.get() + 1);
                Ok(Fake {
                    shared: factory_shared.clone(),
                })
            }),
            Box::new(move || {
                check_shared
                    .node_checks
                    .set(check_shared.node_checks.get() + 1);
                Ok(node_major)
            }),
        )
        .with_timeout(Duration::from_millis(300));
        (client, shared)
    }

    pub fn sidecar(version: &str) -> (Sidecar<Fake>, Shared) {
        sidecar_with_node(version, 24)
    }

    /// A progress that is never cancelled.
    pub struct Idle;

    impl Progress for Idle {
        fn tick(&self, _message: &str) {}
        fn is_cancelled(&self) -> bool {
            false
        }
    }

    /// A progress that is cancelled from the `n`th question on, and remembers what it was told.
    pub struct CancelAfter {
        pub asked: Cell<u32>,
        pub limit: u32,
        pub ticks: RefCell<Vec<String>>,
    }

    impl CancelAfter {
        pub fn new(limit: u32) -> Self {
            Self {
                asked: Cell::new(0),
                limit,
                ticks: RefCell::new(Vec::new()),
            }
        }
    }

    impl Progress for CancelAfter {
        fn tick(&self, message: &str) {
            self.ticks.borrow_mut().push(message.to_owned());
        }
        fn is_cancelled(&self) -> bool {
            self.asked.set(self.asked.get() + 1);
            self.asked.get() > self.limit
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fake::*;
    use openidea_plugin::mock::MockHost;
    use std::collections::VecDeque;

    // -- node versions ----------------------------------------------------------------------------

    #[test]
    fn parses_node_versions() {
        assert_eq!(parse_node_major("v24.1.0\n"), Some(24));
        assert_eq!(parse_node_major("v8.17.0"), Some(8));
        assert_eq!(parse_node_major("23.9"), Some(23));
        assert_eq!(parse_node_major("Now using node v22\nv22.4.1\n"), Some(22));
        assert_eq!(parse_node_major("v24abc.1"), None);
        assert_eq!(parse_node_major("nope"), None);
        assert_eq!(parse_node_major(""), None);
    }

    #[test]
    fn an_old_node_is_refused_before_anything_is_started() {
        let (mut client, shared) = sidecar_with_node("1.0.0", 22);
        let error = client.call("scan", json!({}), &Idle).unwrap_err();
        assert_eq!(error.kind, FailureKind::Unavailable);
        assert!(
            error
                .message
                .contains("needs Node.js 24 or newer, but Node is version 22"),
            "{error}"
        );
        assert!(error.message.contains("Settings › Plugins"));
        assert_eq!(shared.starts.get(), 0);
        assert!(shared.sent.borrow().is_empty());
    }

    #[test]
    fn node_is_probed_once_per_child_and_again_after_a_restart() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared.reply(json!({"id": 2, "result": 1}));
        client.call("a", json!({}), &Idle).unwrap();
        shared.reply(json!({"id": 3, "result": 1}));
        client.call("a3", json!({}), &Idle).unwrap();
        assert_eq!(shared.node_checks.get(), 1, "once per child, not per call");
        // a restart may follow a Node upgrade: the next child is checked against the Node it will run on
        client.restart();
        shared.reply(json!({"id": 4, "result": "1.0.0"}));
        shared.reply(json!({"id": 5, "result": 2}));
        client.call("b", json!({}), &Idle).unwrap();
        assert_eq!(shared.node_checks.get(), 2);
        assert_eq!(shared.starts.get(), 2);
    }

    #[test]
    fn node_probe_failures_keep_their_kind() {
        let mut client = Sidecar::<Fake>::new(
            "1.0.0",
            Box::new(|| unreachable!("never started")),
            Box::new(|| {
                Err(from_host_error(
                    "Could not start Node.js",
                    &Error::Denied("project is not trusted".into()),
                ))
            }),
        );
        assert_eq!(
            client.call("scan", json!({}), &Idle).unwrap_err().kind,
            FailureKind::Untrusted
        );
    }

    // -- host errors ------------------------------------------------------------------------------

    #[test]
    fn host_errors_are_classified() {
        let untrusted = from_host_error("x", &Error::Denied("project is not trusted".into()));
        assert_eq!(untrusted.kind, FailureKind::Untrusted);
        let restricted =
            from_host_error("x", &Error::Failed("project is in Restricted Mode".into()));
        assert_eq!(restricted.kind, FailureKind::Untrusted);
        let denied = from_host_error(
            "Could not start Node.js",
            &Error::Denied("process:node".into()),
        );
        assert_eq!(denied.kind, FailureKind::Denied);
        assert!(
            denied.message.contains("process:node")
                && denied.message.contains("Settings › Plugins")
        );
        assert_eq!(
            from_host_error("x", &Error::Cancelled).kind,
            FailureKind::Cancelled
        );
        let other = from_host_error("Could not start Node.js", &Error::NotFound("node".into()));
        assert_eq!(other.kind, FailureKind::Unavailable);
        assert!(other.message.starts_with("Could not start Node.js: "));
    }

    // -- framing, ids, replies --------------------------------------------------------------------

    #[test]
    fn handshake_then_call_skips_replies_to_other_ids() {
        let (mut client, shared) = sidecar("1.2.3");
        shared.reply(json!({"id": 1, "result": "1.2.3"}));
        shared.reply(json!({"id": 999, "result": {"late": true}}));
        shared.raw("not json at all");
        shared.raw("");
        shared.reply(json!({"id": null, "error": "no id"}));
        shared.reply(json!({"id": 2, "result": {"ok": true}}));
        let value = client
            .call("scan", json!({"pkgFile": "/p/package.json"}), &Idle)
            .unwrap();
        assert_eq!(value, json!({"ok": true}));
        assert_eq!(shared.starts.get(), 1);
        let requests = shared.requests();
        assert_eq!(
            requests[0],
            json!({"id": 1, "method": "version", "params": null})
        );
        assert_eq!(
            requests[1],
            json!({"id": 2, "method": "scan", "params": {"pkgFile": "/p/package.json"}})
        );
    }

    #[test]
    fn ids_keep_counting_across_calls_and_the_handshake_runs_once() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared.reply(json!({"id": 2, "result": "first"}));
        shared.reply(json!({"id": 3, "result": "second"}));
        assert_eq!(client.call("a", json!({}), &Idle).unwrap(), json!("first"));
        assert_eq!(client.call("b", json!({}), &Idle).unwrap(), json!("second"));
        assert_eq!(shared.methods(), ["version", "a", "b"]);
    }

    #[test]
    fn a_reply_that_arrives_late_is_skipped_by_the_next_request() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        let cancelled = CancelAfter::new(2);
        // The scan (id 2) never answers before the user cancels.
        let error = client.call("scan", json!({}), &cancelled).unwrap_err();
        assert_eq!(error.kind, FailureKind::Cancelled);
        // Its reply shows up while the next request waits.
        shared.reply(json!({"id": 2, "result": {"stale": true}}));
        shared.reply(json!({"id": 3, "result": {"fresh": true}}));
        assert_eq!(
            client.call("scan", json!({}), &Idle).unwrap(),
            json!({"fresh": true})
        );
        assert_eq!(
            shared.starts.get(),
            1,
            "a cancel does not restart the sidecar"
        );
    }

    #[test]
    fn an_error_reply_is_a_request_failure_and_keeps_the_child() {
        let (mut client, shared) = sidecar("1.2.3");
        shared.reply(json!({"id": 1, "result": "1.2.3"}));
        shared.reply(json!({"id": 2, "error": "no package.json"}));
        let error = client.call("scan", json!({}), &Idle).unwrap_err();
        assert_eq!(
            error,
            SidecarError::new(FailureKind::Request, "no package.json")
        );
        shared.reply(json!({"id": 3, "result": 7}));
        assert_eq!(client.call("scan", json!({}), &Idle).unwrap(), json!(7));
        assert_eq!(shared.starts.get(), 1);
    }

    #[test]
    fn a_non_string_error_is_rendered() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared.reply(json!({"id": 2, "error": {"code": 5}}));
        assert_eq!(
            client.call("scan", json!({}), &Idle).unwrap_err().message,
            r#"{"code":5}"#
        );
    }

    #[test]
    fn a_reply_with_neither_result_nor_error_is_null_as_in_kotlin() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared.reply(json!({"id": 2}));
        assert_eq!(client.call("scan", json!({}), &Idle).unwrap(), Value::Null);
    }

    #[test]
    fn a_silent_sidecar_times_out() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        let error = client.call("scan", json!({}), &Idle).unwrap_err();
        assert_eq!(error.kind, FailureKind::Unavailable);
        assert!(error.message.contains("did not answer \"scan\""), "{error}");
    }

    #[test]
    fn a_waiting_request_reports_to_its_task() {
        let (client, shared) = sidecar("1.0.0");
        let mut client = client.with_timeout(Duration::from_millis(1500));
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        let progress = CancelAfter::new(u32::MAX);
        let _ = client.call("scan", json!({}), &progress);
        let ticks = progress.ticks.borrow();
        assert_eq!(ticks[0], "Pkg Guard: starting the scanner");
        assert!(
            ticks
                .iter()
                .any(|t| t.starts_with("Pkg Guard: waiting for the scanner")),
            "{ticks:?}"
        );
    }

    #[test]
    fn cancelling_before_the_start_starts_nothing() {
        let (mut client, shared) = sidecar("1.0.0");
        let error = client
            .call("scan", json!({}), &CancelAfter::new(0))
            .unwrap_err();
        assert_eq!(error.kind, FailureKind::Cancelled);
        assert_eq!(shared.starts.get(), 0);
    }

    // -- version ----------------------------------------------------------------------------------

    #[test]
    fn version_mismatch_is_sticky_and_survives_a_restart() {
        let (mut client, shared) = sidecar("1.2.3");
        shared.reply(json!({"id": 1, "result": "0.2.1"}));
        let first = client.call("scan", json!({}), &Idle).unwrap_err();
        assert!(
            first
                .message
                .contains("scanner is version 0.2.1 but the plugin is 1.2.3"),
            "{first}"
        );
        assert!(first.message.contains("Settings › Plugins"));
        assert_eq!(shared.killed.get(), 1, "the mismatching child is killed");
        let second = client.call("scan", json!({}), &Idle).unwrap_err();
        assert_eq!(second, first);
        client.restart();
        assert_eq!(client.call("scan", json!({}), &Idle).unwrap_err(), first);
        assert_eq!(
            shared.sent.borrow().len(),
            1,
            "later calls never ask the sidecar again"
        );
        assert_eq!(shared.starts.get(), 1);
    }

    #[test]
    fn a_non_string_version_is_an_error() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": 3}));
        assert!(
            client
                .call("scan", json!({}), &Idle)
                .unwrap_err()
                .message
                .contains("invalid version")
        );
    }

    // -- restart ----------------------------------------------------------------------------------

    #[test]
    fn a_child_that_exits_mid_request_is_restarted_once_and_proves_its_version_again() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared.closed(); // exits while answering scan (id 2)
        shared.reply(json!({"id": 3, "result": "1.0.0"}));
        shared.reply(json!({"id": 4, "result": {"ok": true}}));
        assert_eq!(
            client.call("scan", json!({}), &Idle).unwrap(),
            json!({"ok": true})
        );
        assert_eq!(shared.starts.get(), 2);
        assert_eq!(shared.killed.get(), 1);
        assert_eq!(shared.methods(), ["version", "scan", "version", "scan"]);
    }

    #[test]
    fn a_restarted_child_of_the_wrong_version_is_not_trusted_with_the_request() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared.closed();
        shared.reply(json!({"id": 3, "result": "2.0.0"}));
        let error = client.call("scan", json!({}), &Idle).unwrap_err();
        assert!(
            error.message.contains("scanner is version 2.0.0"),
            "{error}"
        );
        assert_eq!(
            shared.methods(),
            ["version", "scan", "version"],
            "the scan is never sent to the new child"
        );
    }

    #[test]
    fn a_child_that_keeps_exiting_gives_up_after_one_restart() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.closed();
        shared.closed();
        let error = client.call("scan", json!({}), &Idle).unwrap_err();
        assert_eq!(error.kind, FailureKind::Unavailable);
        assert!(error.message.contains("exited before answering"));
        assert_eq!(shared.starts.get(), 2);
    }

    #[test]
    fn a_dead_child_found_by_a_failed_write_is_restarted() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared.reply(json!({"id": 2, "result": "a"}));
        client.call("a", json!({}), &Idle).unwrap();
        // The platform reclaimed the child between calls: the next write fails.
        *shared.send_error.borrow_mut() = Some(TransportError::Closed);
        // the failed write used id 3
        shared.reply(json!({"id": 4, "result": "1.0.0"}));
        shared.reply(json!({"id": 5, "result": "b"}));
        assert_eq!(client.call("b", json!({}), &Idle).unwrap(), json!("b"));
        assert_eq!(shared.starts.get(), 2);
    }

    #[test]
    fn a_start_failure_is_reported_and_retried_by_the_next_call() {
        let calls = std::rc::Rc::new(std::cell::Cell::new(0));
        let counted = calls.clone();
        let mut client = Sidecar::<Fake>::new(
            "1.0.0",
            Box::new(move || {
                counted.set(counted.get() + 1);
                Err(SidecarError::unavailable("Could not start Node.js"))
            }),
            Box::new(|| Ok(24)),
        );
        assert!(client.call("scan", json!({}), &Idle).is_err());
        assert!(client.call("scan", json!({}), &Idle).is_err());
        assert_eq!(calls.get(), 2);
    }

    // -- ChildTransport ---------------------------------------------------------------------------

    /// A child that returns scripted chunks: `poll` pops from `polls`, `wait` from `waits`.
    #[derive(Default)]
    struct Script {
        polls: VecDeque<host::Chunk>,
        waits: VecDeque<host::Chunk>,
        written: Vec<String>,
        killed: bool,
        waited: u32,
        polled: u32,
        /// Fails `write` with this.
        write_error: Option<Error>,
        /// Fails the next `poll` with this.
        poll_error: Option<Error>,
    }

    impl ChunkSource for Script {
        fn poll(&mut self, _max: u32) -> Result<host::Chunk, Error> {
            self.polled += 1;
            if let Some(error) = self.poll_error.take() {
                return Err(error);
            }
            Ok(self.polls.pop_front().unwrap_or_default())
        }
        fn wait(&mut self, _timeout_ms: u32) -> Result<host::Chunk, Error> {
            self.waited += 1;
            Ok(self.waits.pop_front().unwrap_or_default())
        }
        fn write(&mut self, text: &str) -> Result<(), Error> {
            if let Some(error) = self.write_error.clone() {
                return Err(error);
            }
            self.written.push(text.to_owned());
            Ok(())
        }
        fn kill(&mut self) {
            self.killed = true;
        }
    }

    fn out(text: &str) -> host::Chunk {
        host::Chunk {
            stdout: text.into(),
            ..Default::default()
        }
    }

    /// What the request loop does: ask again while no line is complete.
    fn read_until_line(transport: &mut ChildTransport<Script>) -> Option<String> {
        for _ in 0..1000 {
            if let Some(line) = transport.read_line(50).unwrap() {
                return Some(line);
            }
        }
        None
    }

    #[test]
    fn line_buffer_splits_joins_and_trims() {
        let mut buffer = LineBuffer::default();
        buffer.push("{\"id\":1,");
        assert_eq!(buffer.next_line(), None);
        buffer.push("\"result\":2}\r\n{\"id\":2}\n{\"id\"");
        assert_eq!(
            buffer.next_line().as_deref(),
            Some("{\"id\":1,\"result\":2}")
        );
        assert_eq!(buffer.next_line().as_deref(), Some("{\"id\":2}"));
        assert_eq!(buffer.next_line(), None);
        assert_eq!(buffer.take_rest().as_deref(), Some("{\"id\""));
        assert_eq!(buffer.take_rest(), None);
    }

    #[test]
    fn child_transport_joins_chunks_into_lines_and_does_not_sleep_when_output_is_waiting() {
        let _host = MockHost::install();
        let mut script = Script::default();
        script.polls.push_back(out("{\"id\":1,\"res"));
        script.polls.push_back(out("ult\":true}\n{\"id\":2,"));
        script.polls.push_back(out("\"result\":false}\n"));
        let mut transport = ChildTransport::new(script);
        assert_eq!(
            read_until_line(&mut transport).as_deref(),
            Some("{\"id\":1,\"result\":true}")
        );
        assert_eq!(
            read_until_line(&mut transport).as_deref(),
            Some("{\"id\":2,\"result\":false}")
        );
        assert_eq!(transport.source.waited, 0);
    }

    #[test]
    fn child_transport_sleeps_once_when_there_is_nothing_and_then_reports_no_line() {
        let _host = MockHost::install();
        let mut transport = ChildTransport::new(Script::default());
        assert_eq!(transport.read_line(50).unwrap(), None);
        assert_eq!(transport.source.waited, 1);
    }

    #[test]
    fn child_transport_takes_a_line_that_arrives_during_the_sleep() {
        let _host = MockHost::install();
        let mut script = Script::default();
        script.waits.push_back(out("{\"id\":9}\n"));
        let mut transport = ChildTransport::new(script);
        assert_eq!(
            transport.read_line(50).unwrap().as_deref(),
            Some("{\"id\":9}")
        );
    }

    #[test]
    fn child_transport_logs_stderr_lines_and_keeps_them_out_of_the_protocol() {
        let host = MockHost::install();
        let mut script = Script::default();
        script.polls.push_back(host::Chunk {
            stderr: "warn: slow regist".into(),
            stdout: "{\"id\":1}\n".into(),
            status: None,
        });
        script.polls.push_back(host::Chunk {
            stderr: "ry\nsecond\n".into(),
            ..Default::default()
        });
        let mut transport = ChildTransport::new(script);
        assert_eq!(
            transport.read_line(50).unwrap().as_deref(),
            Some("{\"id\":1}")
        );
        assert_eq!(transport.read_line(50).unwrap(), None);
        let logs: Vec<String> = host
            .logs()
            .into_iter()
            .map(|(_, message)| message)
            .collect();
        assert!(
            logs.contains(&"sidecar: warn: slow registry".to_owned()),
            "{logs:?}"
        );
        assert!(logs.contains(&"sidecar: second".to_owned()), "{logs:?}");
    }

    #[test]
    fn child_transport_returns_the_last_output_before_reporting_the_exit() {
        let host = MockHost::install();
        let mut script = Script::default();
        script.polls.push_back(host::Chunk {
            stdout: "{\"id\":3,\"result\":1}\n{\"id\":4,\"result\":".into(),
            stderr: "boom".into(),
            status: Some(1),
        });
        let mut transport = ChildTransport::new(script);
        assert_eq!(
            transport.read_line(50).unwrap().as_deref(),
            Some("{\"id\":3,\"result\":1}")
        );
        assert_eq!(
            transport.read_line(50).unwrap().as_deref(),
            Some("{\"id\":4,\"result\":")
        );
        assert_eq!(transport.read_line(50), Err(TransportError::Closed));
        assert_eq!(transport.send_line("x"), Err(TransportError::Closed));
        let logs: Vec<String> = host
            .logs()
            .into_iter()
            .map(|(_, message)| message)
            .collect();
        assert!(logs.contains(&"sidecar: boom".to_owned()));
        assert!(logs.iter().any(|m| m.contains("exited with status 1")));
    }

    #[test]
    fn child_transport_writes_one_line_per_request_and_kills() {
        let _host = MockHost::install();
        let mut transport = ChildTransport::new(Script::default());
        transport.send_line("{\"id\":1}").unwrap();
        transport.kill();
        assert_eq!(transport.source.written, ["{\"id\":1}\n"]);
        assert!(transport.source.killed);
        let mut dead = ChildTransport::new(Script {
            write_error: Some(Error::Failed("the process already ended".into())),
            ..Default::default()
        });
        assert_eq!(dead.send_line("x"), Err(TransportError::Closed));
    }

    // -- big replies, cancellation, errors of the child --------------------------------------------

    /// A reply line of about `bytes`, as JSON text.
    fn big_reply(id: u64, bytes: usize) -> String {
        format!("{{\"id\":{id},\"result\":\"{}\"}}", "x".repeat(bytes))
    }

    #[test]
    fn a_reply_over_one_mebibyte_arrives_whole_when_it_comes_in_pieces() {
        let _host = MockHost::install();
        let line = big_reply(1, 3 << 19); // 1.5 MiB
        let mut script = Script::default();
        let mut rest = line.as_str();
        while !rest.is_empty() {
            let mut cut = rest.len().min(600 << 10);
            while !rest.is_char_boundary(cut) {
                cut -= 1;
            }
            script.polls.push_back(out(&rest[..cut]));
            rest = &rest[cut..];
        }
        script.polls.push_back(out("\n"));
        let mut transport = ChildTransport::new(script);
        let got = read_until_line(&mut transport).unwrap();
        assert_eq!(got.len(), line.len());
        assert_eq!(got, line);
    }

    #[test]
    fn a_big_reply_goes_through_the_client_end_to_end() {
        let _host = MockHost::install();
        let mut script = Script::default();
        script
            .polls
            .push_back(out("{\"id\":1,\"result\":\"1.0.0\"}\n"));
        let line = big_reply(2, 2 << 20);
        for piece in line.as_bytes().chunks(700 << 10) {
            script
                .polls
                .push_back(out(std::str::from_utf8(piece).unwrap()));
        }
        script.polls.push_back(out("\n"));
        let mut transport = Some(ChildTransport::new(script));
        let mut client = Sidecar::new(
            "1.0.0",
            Box::new(move || Ok(transport.take().expect("started once"))),
            Box::new(|| Ok(24)),
        );
        let value = client.call("scan", json!({}), &Idle).unwrap();
        assert_eq!(value.as_str().unwrap().len(), 2 << 20);
    }

    #[test]
    fn the_host_is_asked_for_a_lossless_stream_with_the_largest_buffer() {
        assert_eq!(STREAM_BUFFER_BYTES, 4 << 20, "the host's maximum");
        assert_eq!(STREAM_MAX_OUTPUT_BYTES, 128 << 20, "the host's maximum");
        assert!(RECYCLE_AFTER_BYTES < u64::from(STREAM_MAX_OUTPUT_BYTES));
    }

    #[test]
    fn a_read_hands_control_back_after_every_chunk_even_without_a_complete_line() {
        let _host = MockHost::install();
        let mut script = Script::default();
        for n in 0..50 {
            script.polls.push_back(host::Chunk {
                stderr: format!("spam {n}\n"),
                ..Default::default()
            });
        }
        let mut transport = ChildTransport::new(script);
        assert_eq!(transport.read_line(50).unwrap(), None);
        assert_eq!(
            transport.source.polled, 1,
            "one chunk per call, so the caller can check cancel and time"
        );
        // a line streamed in pieces behaves the same
        let mut piecewise = Script::default();
        piecewise.polls.push_back(out("{\"id\":"));
        piecewise.polls.push_back(out("1}"));
        piecewise.polls.push_back(out("\n"));
        let mut transport = ChildTransport::new(piecewise);
        assert_eq!(transport.read_line(50).unwrap(), None);
        assert_eq!(transport.read_line(50).unwrap(), None);
        assert_eq!(
            transport.read_line(50).unwrap().as_deref(),
            Some("{\"id\":1}")
        );
    }

    #[test]
    fn a_request_stays_cancellable_while_the_child_only_writes_to_stderr() {
        let _host = MockHost::install();
        let mut script = Script::default();
        script
            .polls
            .push_back(out("{\"id\":1,\"result\":\"1.0.0\"}\n"));
        for _ in 0..5000 {
            script.polls.push_back(host::Chunk {
                stderr: "noise\n".into(),
                ..Default::default()
            });
        }
        let mut transport = Some(ChildTransport::new(script));
        let mut client = Sidecar::new(
            "1.0.0",
            Box::new(move || Ok(transport.take().unwrap())),
            Box::new(|| Ok(24)),
        );
        let error = client
            .call("scan", json!({}), &CancelAfter::new(20))
            .unwrap_err();
        assert_eq!(error.kind, FailureKind::Cancelled);
    }

    #[test]
    fn the_sdk_error_survives_to_the_transport() {
        let _host = MockHost::install();
        let mut cancelled = ChildTransport::new(Script {
            poll_error: Some(Error::Cancelled),
            ..Default::default()
        });
        assert_eq!(cancelled.read_line(10), Err(TransportError::Cancelled));
        let mut cancelled_write = ChildTransport::new(Script {
            write_error: Some(Error::Cancelled),
            ..Default::default()
        });
        assert_eq!(
            cancelled_write.send_line("x"),
            Err(TransportError::Cancelled)
        );
        // a write that merely timed out says nothing about the child
        let mut timed_out = ChildTransport::new(Script {
            write_error: Some(Error::Failed("stdin write timed out".into())),
            ..Default::default()
        });
        assert!(matches!(
            timed_out.send_line("x"),
            Err(TransportError::Failed(_))
        ));
        for text in ["the process already ended", "its stdin is closed"] {
            let mut gone = ChildTransport::new(Script {
                write_error: Some(Error::Failed(text.into())),
                ..Default::default()
            });
            assert_eq!(gone.send_line("x"), Err(TransportError::Closed), "{text}");
        }
    }

    #[test]
    fn going_over_the_output_ceiling_is_a_closed_child_that_gets_restarted() {
        let _host = MockHost::install();
        let overflow = Error::Failed("process stdout exceeded 128 MiB limit".into());
        assert!(is_output_overflow(&overflow));
        assert!(!is_output_overflow(&Error::Failed("boom".into())));
        let mut transport = ChildTransport::new(Script {
            poll_error: Some(overflow),
            ..Default::default()
        });
        assert_eq!(transport.read_line(10), Err(TransportError::Closed));
        // through the client: the overflow in mid-request restarts once and the new child answers
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared.closed();
        shared.reply(json!({"id": 3, "result": "1.0.0"}));
        shared.reply(json!({"id": 4, "result": 7}));
        assert_eq!(client.call("scan", json!({}), &Idle).unwrap(), json!(7));
        assert_eq!(shared.starts.get(), 2);
    }

    #[test]
    fn a_cancel_inside_a_read_or_write_is_quiet_control_flow() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared
            .replies
            .borrow_mut()
            .push_back(Err(TransportError::Cancelled));
        let error = client.call("scan", json!({}), &Idle).unwrap_err();
        assert_eq!(error, SidecarError::cancelled());
        assert_eq!(shared.starts.get(), 1, "no restart for a cancel");
        *shared.send_error.borrow_mut() = Some(TransportError::Cancelled);
        assert_eq!(
            client.call("scan", json!({}), &Idle).unwrap_err().kind,
            FailureKind::Cancelled
        );
        assert_eq!(shared.starts.get(), 1);
    }

    #[test]
    fn a_transport_that_fails_is_dropped_so_the_next_call_starts_a_new_child() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared
            .replies
            .borrow_mut()
            .push_back(Err(TransportError::Failed("broken pipe".into())));
        let error = client.call("scan", json!({}), &Idle).unwrap_err();
        assert_eq!(error.kind, FailureKind::Unavailable);
        assert!(!client.is_running());
        assert_eq!(shared.killed.get(), 1);
        shared.reply(json!({"id": 3, "result": "1.0.0"}));
        shared.reply(json!({"id": 4, "result": 1}));
        assert_eq!(client.call("scan", json!({}), &Idle).unwrap(), json!(1));
        assert_eq!(shared.starts.get(), 2);
        // and a failed send does the same
        *shared.send_error.borrow_mut() = Some(TransportError::Failed("nope".into()));
        assert!(client.call("scan", json!({}), &Idle).is_err());
        assert!(!client.is_running());
    }

    #[test]
    fn a_child_that_printed_nearly_the_ceiling_is_replaced_before_the_next_request() {
        let _host = MockHost::install();
        let mut script = Script::default();
        script.polls.push_back(out("{\"id\":1}\n"));
        let mut transport = ChildTransport::new(script);
        transport.recycle_after = 5;
        assert!(!transport.is_worn());
        transport.read_line(10).unwrap();
        assert!(transport.is_worn());
    }

    #[test]
    fn a_worn_child_is_swapped_for_a_new_one_between_requests() {
        struct Worn(Shared, bool);
        impl Transport for Worn {
            fn send_line(&mut self, line: &str) -> Result<(), TransportError> {
                self.0.sent.borrow_mut().push(line.to_owned());
                Ok(())
            }
            fn read_line(&mut self, _t: u32) -> Result<Option<String>, TransportError> {
                self.0.replies.borrow_mut().pop_front().transpose()
            }
            fn kill(&mut self) {
                self.0.killed.set(self.0.killed.get() + 1);
            }
            fn is_worn(&self) -> bool {
                self.1
            }
        }
        let shared = Shared::new();
        let starts = shared.clone();
        let mut client = Sidecar::new(
            "1.0.0",
            Box::new(move || {
                starts.starts.set(starts.starts.get() + 1);
                Ok(Worn(starts.clone(), true))
            }),
            Box::new(|| Ok(24)),
        );
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared.reply(json!({"id": 2, "result": "a"}));
        client.call("a", json!({}), &Idle).unwrap();
        shared.reply(json!({"id": 3, "result": "1.0.0"}));
        shared.reply(json!({"id": 4, "result": "b"}));
        client.call("b", json!({}), &Idle).unwrap();
        assert_eq!(shared.starts.get(), 2);
        assert_eq!(shared.killed.get(), 1);
    }

    // -- progress -----------------------------------------------------------------------------------

    #[test]
    fn a_tick_does_not_overwrite_the_batch_progress_of_a_real_task() {
        let host = MockHost::install();
        let task = host::begin_task("Pkg Guard: scanning 3 manifests", true);
        task.report(1, Some(3), Some("Scanning app"));
        Progress::tick(&task, "Pkg Guard: waiting for the scanner (3s)");
        assert!(!Progress::is_cancelled(&task));
        let reports = &host.tasks()[0].reports;
        assert_eq!(reports.len(), 1, "{reports:?}");
        assert_eq!(reports[0], (1, Some(3), Some("Scanning app".to_owned())));
    }

    // -- starting node ------------------------------------------------------------------------------

    #[test]
    fn the_node_probe_runs_in_the_project_with_an_empty_stdin() {
        let host = MockHost::install().with_capabilities(&["process:node"]);
        let seen = std::rc::Rc::new(std::cell::RefCell::new(None));
        let record = seen.clone();
        host.on_process("node", move |_args, stdin| {
            *record.borrow_mut() = Some(stdin.map(str::to_owned));
            Ok(openidea_plugin::ProcessOutput {
                status: Some(0),
                stdout: "v24.1.0\n".into(),
                stderr: String::new(),
            })
        });
        let project = host::invoking_project().unwrap();
        assert_eq!(probe_node(&project), Ok(24));
        assert_eq!(
            *seen.borrow(),
            Some(Some(String::new())),
            "EOF, not an inherited stdin"
        );
        assert_eq!(host.process_runs()[0].cwd.as_deref(), Some("/project"));
    }

    // -- one sidecar per project --------------------------------------------------------------------

    fn pool_of_fakes(cap: usize) -> (Pool<Fake>, Shared) {
        let shared = Shared::new();
        let make_shared = shared.clone();
        let pool = Pool::new(Box::new(move |_root| {
            let factory = make_shared.clone();
            let check = make_shared.clone();
            Sidecar::new(
                "1.0.0",
                Box::new(move || {
                    factory.starts.set(factory.starts.get() + 1);
                    Ok(Fake {
                        shared: factory.clone(),
                    })
                }),
                Box::new(move || {
                    check.node_checks.set(check.node_checks.get() + 1);
                    Ok(24)
                }),
            )
            .with_timeout(Duration::from_millis(300))
        }))
        .with_cap(cap);
        (pool, shared)
    }

    #[test]
    fn each_project_root_has_its_own_sidecar_and_one_spelling_of_a_root_is_one_sidecar() {
        let (mut pool, shared) = pool_of_fakes(6);
        // every sidecar counts its own request ids
        for _ in 0..2 {
            shared.reply(json!({"id": 1, "result": "1.0.0"}));
            shared.reply(json!({"id": 2, "result": "ok"}));
        }
        pool.sidecar("/a").call("scan", json!({}), &Idle).unwrap();
        pool.sidecar("/b").call("scan", json!({}), &Idle).unwrap();
        assert_eq!(
            shared.starts.get(),
            2,
            "a child per root, started for that root"
        );
        // a second call for /a reuses its child, and one root in two spellings is one sidecar
        shared.reply(json!({"id": 3, "result": "again"}));
        pool.sidecar("/a").call("scan", json!({}), &Idle).ok();
        assert_eq!(shared.starts.get(), 2);
        pool.sidecar("C:\\w\\app\\")
            .call("scan", json!({}), &Idle)
            .ok();
        pool.sidecar("c:/w/app").call("scan", json!({}), &Idle).ok();
        assert_eq!(pool.roots(), ["/b", "/a", "c:/w/app"].map(String::from));
    }

    #[test]
    fn with_running_reaches_only_the_sidecar_of_that_root_and_only_while_it_runs() {
        let (mut pool, shared) = pool_of_fakes(6);
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared.reply(json!({"id": 2, "result": 1}));
        pool.sidecar("/a").call("scan", json!({}), &Idle).unwrap();
        pool.sidecar("/b"); // made, never started
        let mut called = Vec::new();
        pool.with_running("/b", |_| {
            called.push("b");
            Ok(())
        })
        .unwrap();
        pool.with_running("/other", |_| {
            called.push("other");
            Ok(())
        })
        .unwrap();
        assert!(called.is_empty(), "no running child, nothing to call");
        pool.with_running("/a", |_| {
            called.push("a");
            Ok(())
        })
        .unwrap();
        assert_eq!(called, ["a"]);
        pool.discard("/a");
        pool.with_running("/a", |_| {
            called.push("again");
            Ok(())
        })
        .unwrap();
        assert_eq!(called, ["a"]);
    }

    #[test]
    fn the_least_recently_used_sidecar_is_evicted_and_killed_at_the_cap() {
        let (mut pool, shared) = pool_of_fakes(2);
        for (n, root) in ["/a", "/b"].into_iter().enumerate() {
            let _ = n;
            shared.reply(json!({"id": 1, "result": "1.0.0"}));
            shared.reply(json!({"id": 2, "result": 1}));
            pool.sidecar(root).call("scan", json!({}), &Idle).unwrap();
        }
        // /a is used again, so /b is the oldest when /c arrives
        shared.reply(json!({"id": 3, "result": 1}));
        pool.sidecar("/a").call("scan", json!({}), &Idle).unwrap();
        assert_eq!(shared.killed.get(), 0);
        pool.sidecar("/c");
        assert_eq!(pool.roots(), ["/a", "/c"]);
        assert_eq!(
            shared.killed.get(),
            1,
            "the evicted sidecar's child was killed"
        );
        const { assert!(MAX_SIDECARS + 2 <= 8) };
    }

    #[test]
    fn the_scan_params_learn_trust_from_the_started_child_not_from_a_literal() {
        let (mut client, shared) = sidecar("1.0.0");
        shared.reply(json!({"id": 1, "result": "1.0.0"}));
        shared.reply(json!({"id": 2, "result": 1}));
        assert!(!client.trusted(), "nothing running, nothing trusted");
        client
            .call_with("scan", &|trusted| json!({"trusted": trusted}), &Idle)
            .unwrap();
        assert_eq!(shared.requests()[1]["params"], json!({"trusted": true}));
        // a refused start never reaches a request
        let mut refused = Sidecar::<Fake>::new(
            "1.0.0",
            Box::new(|| {
                Err(SidecarError::new(
                    FailureKind::Untrusted,
                    "project is not trusted",
                ))
            }),
            Box::new(|| Ok(24)),
        );
        let called = std::cell::Cell::new(false);
        let error = refused
            .call_with(
                "scan",
                &|_| {
                    called.set(true);
                    json!({})
                },
                &Idle,
            )
            .unwrap_err();
        assert_eq!(error.kind, FailureKind::Untrusted);
        assert!(!called.get());
    }

    // -- environment ------------------------------------------------------------------------------

    #[test]
    fn variables_the_host_says_are_set_are_dropped_and_the_start_is_retried() {
        let mut seen: Vec<Vec<&str>> = Vec::new();
        let started =
            start_without_conflicts(&[("NODE_USE_ENV_PROXY", "1"), ("OTHER", "2")], |extra| {
                seen.push(extra.iter().map(|(name, _)| *name).collect());
                if extra.iter().any(|(name, _)| *name == "NODE_USE_ENV_PROXY") {
                    Err(Error::Invalid(
                        "environment variable \"NODE_USE_ENV_PROXY\" already exists".into(),
                    ))
                } else {
                    Ok("started")
                }
            });
        assert_eq!(started, Ok("started"));
        assert_eq!(seen, [vec!["NODE_USE_ENV_PROXY", "OTHER"], vec!["OTHER"]]);
    }

    #[test]
    fn the_variable_is_matched_in_the_host_message_ignoring_case() {
        let started = start_without_conflicts(&[("NODE_USE_ENV_PROXY", "1")], |extra| {
            if extra.is_empty() {
                Ok("started")
            } else {
                Err(Error::Invalid(
                    "environment variable \"node_use_env_proxy\" already exists".into(),
                ))
            }
        });
        assert_eq!(started, Ok("started"));
    }

    #[test]
    fn an_error_that_names_no_variable_is_not_retried() {
        let mut calls = 0;
        let result: Result<(), Error> = start_without_conflicts(PROXY_ENV, |_| {
            calls += 1;
            Err(Error::NotFound("node".into()))
        });
        assert_eq!(result, Err(Error::NotFound("node".into())));
        assert_eq!(calls, 1);
    }

    #[test]
    fn spawn_writes_the_script_and_starts_node() {
        let _host = MockHost::install().with_capabilities(&["process:node"]);
        let project = host::invoking_project().unwrap();
        let _transport = spawn_node("0.2.1", "// script", &project).unwrap();
        let dir = host::fs::plugin_dir().unwrap();
        assert_eq!(
            host::fs::read_file(&join(&dir, "server-0.2.1.js")).unwrap(),
            "// script"
        );
    }

    #[test]
    fn the_script_is_written_under_a_versioned_name_and_left_alone_when_identical() {
        let _host = MockHost::install();
        let first = install_script("0.2.1", "one").unwrap();
        assert!(first.ends_with("/server-0.2.1.js"), "{first}");
        assert_eq!(host::fs::read_file(&first).unwrap(), "one");
        // A different script of the same version is replaced; another version has its own file.
        assert_eq!(install_script("0.2.1", "two").unwrap(), first);
        assert_eq!(host::fs::read_file(&first).unwrap(), "two");
        let other = install_script("0.3.0", "three").unwrap();
        assert_ne!(other, first);
        assert_eq!(host::fs::read_file(&first).unwrap(), "two");
    }

    #[test]
    fn join_keeps_the_separator_of_the_directory() {
        assert_eq!(join("/a/b", "c.js"), "/a/b/c.js");
        assert_eq!(join("/a/b/", "c.js"), "/a/b/c.js");
        assert_eq!(
            join("C:\\Users\\me\\plugin", "c.js"),
            "C:\\Users\\me\\plugin\\c.js"
        );
    }
}
