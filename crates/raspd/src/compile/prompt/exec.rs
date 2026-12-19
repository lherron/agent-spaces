//! The exec a section runs: `execFile('bash', ['-c', command], { cwd, env,
//! timeout, maxBuffer: 1 MiB })` and `formatExecFailure`, measured against
//! Bun 1.3 (T-13048).
use super::{Ctx, EnvMap};
use crate::compile::util::js_trim;
use crate::json::J;
use std::io::Read;
use std::process::{Child, Command, Stdio};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const MAX_BUFFER: usize = 1024 * 1024;
/// How long a timed-out tree gets to exit after each signal.
const KILL_GRACE: Duration = Duration::from_millis(250);

/// The command and everything it starts: its process group on Unix, a job
/// object on Windows, where killing Git's bash launcher leaves the real bash
/// and its children running.
struct Tree(
    #[cfg(unix)] i32,
    #[cfg(windows)] windows_sys::Win32::Foundation::HANDLE,
);

#[cfg(unix)]
impl Tree {
    fn of(child: &Child) -> Self {
        Self(child.id() as i32)
    }

    fn terminate(&self, force: bool) {
        let signal = if force { libc::SIGKILL } else { libc::SIGTERM };
        // SAFETY: signals only the group this child was started to lead.
        unsafe { libc::kill(-self.0, signal) };
    }
}

#[cfg(windows)]
impl Tree {
    /// A null job (creation or assignment refused) leaves only the child to kill.
    fn of(child: &Child) -> Self {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW};
        // SAFETY: an unnamed job with default security, and a live child handle.
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if !job.is_null() {
                AssignProcessToJobObject(job, child.as_raw_handle());
            }
            Self(job)
        }
    }

    fn terminate(&self, _force: bool) {
        if !self.0.is_null() {
            // SAFETY: the job handle is open until drop.
            unsafe { windows_sys::Win32::System::JobObjects::TerminateJobObject(self.0, 1) };
        }
    }
}

#[cfg(windows)]
impl Drop for Tree {
    /// Without kill-on-close, so what a finished command left running stays up.
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: closes the handle `of` opened, once.
            unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0) };
        }
    }
}

fn reader(mut stream: impl Read + Send + 'static) -> JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut buf = vec![];
        let _ = (&mut stream)
            .take(MAX_BUFFER as u64 + 1)
            .read_to_end(&mut buf);
        buf
    })
}

/// Node's name for a signal, for the ones raspd words.
#[cfg(unix)]
fn signal_name(signal: i32) -> Option<&'static str> {
    Some(match signal {
        libc::SIGHUP => "SIGHUP",
        libc::SIGINT => "SIGINT",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGILL => "SIGILL",
        libc::SIGTRAP => "SIGTRAP",
        libc::SIGABRT => "SIGABRT",
        libc::SIGBUS => "SIGBUS",
        libc::SIGFPE => "SIGFPE",
        libc::SIGKILL => "SIGKILL",
        libc::SIGUSR1 => "SIGUSR1",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGUSR2 => "SIGUSR2",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGALRM => "SIGALRM",
        libc::SIGTERM => "SIGTERM",
        _ => return None,
    })
}

/// The context every exec of one resolution runs in. `Ctx` cannot cross
/// threads (its replay ledger is a `RefCell`); these borrowed parts can.
#[derive(Clone, Copy)]
pub(super) struct ExecInputs<'a> {
    cwd: &'a str,
    env: Option<&'a EnvMap>,
}

impl<'a> ExecInputs<'a> {
    pub(super) fn new(ctx: &'a Ctx) -> Self {
        // Bun: `execCwd ?? projectRoot ?? agentRoot` (no execCwd on a compile).
        let cwd = ctx
            .pinned
            .as_ref()
            .and_then(|p| p.context.get("execInputs"))
            .and_then(|i| i.get("cwd"))
            .and_then(J::as_str)
            .unwrap_or_else(|| ctx.project_root.as_deref().unwrap_or(&ctx.agent_root));
        Self {
            cwd,
            env: ctx.exec_env.as_ref(),
        }
    }
}

/// `run_exec`'s answer: trimmed stdout, or the worded failure.
pub(super) type ExecResult = Result<String, Option<String>>;

/// The trimmed stdout on exit 0, else `formatExecFailure` of the error Bun's
/// execFile raises (unbounded), or `None` where raspd has no wording for it.
pub(super) fn run_exec(command: &str, timeout: Option<f64>, inputs: ExecInputs) -> ExecResult {
    #[cfg(unix)]
    use std::os::unix::process::{CommandExt, ExitStatusExt};
    let timeout_ms = timeout.unwrap_or(5000.0);
    #[cfg(windows)]
    let mut cmd = Command::new(super::super::util::git_bash());
    #[cfg(unix)]
    let mut cmd = Command::new("bash");
    cmd.arg("-c").arg(command).current_dir(inputs.cwd);
    if let Some(env) = inputs.env {
        cmd.env_clear().envs(env);
    }
    // Node leaves the child's stdin pipe open and unwritten.
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd.spawn().map_err(|_| None)?;
    let tree = Tree::of(&child);
    let stdin = child.stdin.take();
    let out_reader = reader(child.stdout.take().ok_or(None)?);
    let err_reader = reader(child.stderr.take().ok_or(None)?);
    // execFile answers once the pipes close, which a descendant can hold open
    // after bash is gone, so the deadline covers both.
    let done = |child: &mut Child| match child.try_wait() {
        Ok(Some(status)) if out_reader.is_finished() && err_reader.is_finished() => {
            Some(Some(status))
        }
        Ok(_) => None,
        Err(_) => Some(None),
    };
    let poll = |child: &mut Child, until: Option<Instant>| loop {
        if let Some(status) = done(child) {
            return Some(status);
        }
        if until.is_some_and(|until| Instant::now() >= until) {
            return None;
        }
        std::thread::sleep(Duration::from_millis(2));
    };
    let deadline =
        (timeout_ms > 0.0).then(|| Instant::now() + Duration::from_millis(timeout_ms as u64));
    let finished = poll(&mut child, deadline);
    let timed_out = finished.is_none();
    let status = match finished {
        Some(status) => status,
        None => {
            // SIGTERM, as Node's timeout kill does, to the whole tree.
            tree.terminate(false);
            if poll(&mut child, Some(Instant::now() + KILL_GRACE)).is_none() {
                tree.terminate(true);
                let _ = child.kill();
                poll(&mut child, Some(Instant::now() + KILL_GRACE));
            }
            None
        }
    };
    drop(stdin);
    // A process that left the tree can still hold a pipe: answer without it.
    let collect = |reader: JoinHandle<Vec<u8>>| {
        if timed_out && !reader.is_finished() {
            return Ok(vec![]);
        }
        reader.join().map_err(|_| None)
    };
    let out = collect(out_reader)?;
    let err = collect(err_reader)?;
    let stderr_text = String::from_utf8_lossy(&err).into_owned();
    // `stderr || error.message`; the message is `Command failed: <cmd>` (Bun
    // appends stderr to it only when there is some).
    let failure = |code: String, signal: &str, killed: bool| {
        let detail = if stderr_text.is_empty() {
            format!("Command failed: bash -c {command}")
        } else {
            stderr_text.clone()
        };
        Some(format!(
            "Exec failed; exit code: {code}; signal: {signal}; timeout: {killed}; stderr: {detail}"
        ))
    };
    if err.len() > MAX_BUFFER {
        return Err(None);
    }
    if out.len() > MAX_BUFFER {
        return Err(if stderr_text.is_empty() {
            Some(
                "Exec failed; exit code: ERR_CHILD_PROCESS_STDIO_MAXBUFFER; signal: none; \
                 timeout: false; stderr: stdout maxBuffer length exceeded"
                    .to_owned(),
            )
        } else {
            None
        });
    }
    if timed_out {
        return Err(failure("unknown".into(), "SIGTERM", true));
    }
    let status = status.ok_or(None)?;
    if let Some(code) = status.code() {
        if code != 0 {
            return Err(failure(code.to_string(), "none", false));
        }
    } else {
        #[cfg(windows)]
        let name = "none";
        #[cfg(unix)]
        let name = status.signal().and_then(signal_name).ok_or(None)?;
        return Err(failure("unknown".into(), name, false));
    }
    Ok(js_trim(&String::from_utf8_lossy(&out)).to_owned())
}

#[cfg(test)]
mod tests {
    use super::super::test_ctx;
    use super::*;

    #[test]
    fn exec_runs_bash_with_trimmed_stdout() {
        let mut c = test_ctx();
        c.agent_root = "/".into();
        c.project_root = None;
        assert_eq!(
            run_exec("printf '  hi \\n'", None, ExecInputs::new(&c))
                .ok()
                .as_deref(),
            Some("hi")
        );
        let started = Instant::now();
        // Bun 1.3's execFile errors, as formatExecFailure words them (T-13048).
        let reason =
            |cmd: &str, ms: f64| run_exec(cmd, Some(ms), ExecInputs::new(&c)).err().flatten();
        assert_eq!(
            reason("exit 3", 5000.0).as_deref(),
            Some(
                "Exec failed; exit code: 3; signal: none; timeout: false; stderr: Command failed: bash -c exit 3"
            )
        );
        assert_eq!(
            reason("echo oops >&2; exit 3", 5000.0).as_deref(),
            Some("Exec failed; exit code: 3; signal: none; timeout: false; stderr: oops\n")
        );
        assert_eq!(
            reason("sleep 60; true", 100.0).as_deref(),
            Some(
                "Exec failed; exit code: unknown; signal: SIGTERM; timeout: true; stderr: Command failed: bash -c sleep 60; true"
            )
        );
        // bash's child holds the pipes; the timeout must not wait for it.
        assert!(started.elapsed() < Duration::from_secs(30));
        assert_eq!(
            reason("kill -9 $$", 5000.0).as_deref(),
            Some(
                "Exec failed; exit code: unknown; signal: SIGKILL; timeout: false; stderr: Command failed: bash -c kill -9 $$"
            )
        );
    }

    /// T-12023: exec runs in the project root when one is known, else agentRoot,
    /// matching Bun's `execCwd ?? projectRoot ?? agentRoot`.
    #[test]
    fn exec_runs_in_project_root_else_agent_root() {
        let base = std::env::temp_dir().join(format!("raspd-exec-cwd-{}", std::process::id()));
        let (project, agent) = (base.join("project"), base.join("agent"));
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&agent).unwrap();
        let real = |p: &std::path::Path| p.canonicalize().unwrap().to_string_lossy().into_owned();
        let (project_real, agent_real) = (real(&project), real(&agent));
        let mut c = test_ctx();
        c.agent_root = agent.to_string_lossy().into_owned();
        c.project_root = Some(project.to_string_lossy().into_owned());
        let in_project = run_exec("pwd -P", None, ExecInputs::new(&c)).ok();
        c.project_root = None;
        let no_project = run_exec("pwd -P", None, ExecInputs::new(&c)).ok();
        std::fs::remove_dir_all(&base).unwrap();
        assert_eq!(in_project, Some(project_real));
        assert_eq!(no_project, Some(agent_real));
    }
}
