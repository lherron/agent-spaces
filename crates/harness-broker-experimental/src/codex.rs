use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
    process::{ExitStatus, Stdio},
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    net::UnixStream,
    process::{Child, ChildStderr, ChildStdin, ChildStdout, Command},
    time::timeout,
};
use tokio_tungstenite::{WebSocketStream, tungstenite::Message};
use uuid::Uuid;

use crate::{
    invocation::Input,
    protocol::{self, DRIVER, Dispatch, VERSION},
};

pub struct Codex {
    child: Option<Child>,
    socket: Option<WebSocketStream<UnixStream>>,
    input: Option<ChildStdin>,
    pub stdout: Option<Lines<BufReader<ChildStdout>>>,
    pub stderr: Option<Lines<BufReader<ChildStderr>>>,
}

impl Codex {
    pub fn spawn(dispatch: &Dispatch) -> protocol::Result<Self> {
        let metadata = fs::metadata(&dispatch.cwd).map_err(|cause| protocol::Error {
            code: -32007,
            message: format!("Invalid cwd: {}", dispatch.cwd),
            data: Some(json!({"cwd": dispatch.cwd, "cause": cause.to_string()})),
        })?;
        if !metadata.is_dir() {
            return Err(protocol::Error {
                code: -32007,
                message: format!("cwd is not a directory: {}", dispatch.cwd),
                data: Some(json!({"cwd": dispatch.cwd})),
            });
        }
        let mut command = Command::new(&dispatch.command);
        command
            .args(&dispatch.args)
            .current_dir(&dispatch.cwd)
            .env_clear()
            .envs(env::vars_os().filter(|(key, _)| key.to_str().is_some_and(protocol::ambient)))
            .envs(&dispatch.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if !dispatch.path_prepend.is_empty() {
            let mut paths: Vec<PathBuf> = dispatch.path_prepend.iter().map(PathBuf::from).collect();
            if let Some(path) = env::var_os("PATH").filter(|path| !path.is_empty()) {
                paths.extend(env::split_paths(&path));
            }
            let path = env::join_paths(paths)
                .map_err(|err| protocol::Error::new(-32010, err.to_string()))?;
            command.env("PATH", path);
        }
        let mut child = command.spawn().map_err(|err| {
            protocol::Error::new(-32005, format!("Unable to start Codex app-server: {err}"))
        })?;
        let missing_pipe =
            |pipe| protocol::Error::new(-32005, format!("Missing Codex {pipe} pipe"));
        let input = child.stdin.take().ok_or_else(|| missing_pipe("stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| missing_pipe("stdout"))?;
        let stderr = child.stderr.take().ok_or_else(|| missing_pipe("stderr"))?;
        Ok(Self {
            child: Some(child),
            socket: None,
            input: Some(input),
            stdout: Some(BufReader::new(stdout).lines()),
            stderr: Some(BufReader::new(stderr).lines()),
        })
    }

    pub fn websocket(socket: WebSocketStream<UnixStream>, mut child: Option<Child>) -> Self {
        let stderr = child.as_mut().and_then(|child| child.stderr.take());
        Self {
            child,
            socket: Some(socket),
            input: None,
            stdout: None,
            stderr: stderr.map(|pipe| BufReader::new(pipe).lines()),
        }
    }

    pub fn pid(&self) -> Option<u32> {
        self.child.as_ref().and_then(Child::id)
    }

    pub async fn next(&mut self) -> Input {
        // Receive from stderr independently of stdout or the websocket.
        let stderr = &mut self.stderr;
        let socket = &mut self.socket;
        let stdout = &mut self.stdout;
        tokio::select! {
            line = async {
                if let Some(socket) = socket {
                    loop {
                        match socket.next().await {
                            Some(Ok(Message::Text(text))) => break Ok(Some(text.to_string())),
                            Some(Ok(Message::Close(_))) | None => break Ok(None),
                            Some(Ok(_)) => {}
                            Some(Err(error)) => break Err(io::Error::other(error)),
                        }
                    }
                } else if let Some(stdout) = stdout {
                    stdout.next_line().await
                } else {
                    Ok(None)
                }
            } => Input::Native(line),
            line = async {
                match stderr {
                    Some(stderr) => stderr.next_line().await,
                    None => std::future::pending().await,
                }
            } => {
                if !matches!(line, Ok(Some(_))) {
                    self.stderr = None;
                }
                Input::Stderr(line)
            }
        }
    }

    pub async fn send(&mut self, value: Value) -> io::Result<()> {
        if let Some(socket) = &mut self.socket {
            return socket
                .send(Message::Text(serde_json::to_string(&value)?.into()))
                .await
                .map_err(io::Error::other);
        }
        let mut frame = serde_json::to_vec(&value)?;
        frame.push(b'\n');
        self.input
            .as_mut()
            .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "Codex input is closed"))?
            .write_all(&frame)
            .await
    }

    pub async fn stop(&mut self, grace: Duration) -> io::Result<Option<ExitStatus>> {
        drop(self.input.take());
        let websocket = self.socket.take();
        let Some(child) = &mut self.child else {
            return Ok(None);
        };
        if websocket.is_some()
            && let Some(pid) = child.id()
        {
            // SAFETY: this is the unreaped subprocess owned by this transport.
            let result = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
            if result != 0 {
                let error = io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::ESRCH) {
                    return Err(error);
                }
            }
        }
        drop(websocket);
        match timeout(grace, child.wait()).await {
            Ok(status) => status.map(Some),
            Err(_) => self.terminate().await,
        }
    }

    pub async fn terminate(&mut self) -> io::Result<Option<ExitStatus>> {
        drop(self.socket.take());
        let Some(child) = &mut self.child else {
            return Ok(None);
        };
        child.kill().await?;
        child.wait().await.map(Some)
    }
}

pub struct Transcript {
    file: File,
    pub path: PathBuf,
    epoch: String,
    sequence: u64,
}

impl Transcript {
    pub fn open(directory: Option<&str>) -> io::Result<Self> {
        let epoch = Uuid::new_v4().to_string();
        let dir = match directory {
            Some(dir) => std::path::absolute(dir)?,
            None => env::temp_dir(),
        };
        fs::create_dir_all(&dir)?;
        let path = dir.join(format!("rust-broker-{epoch}.provider-transcript.jsonl"));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        Ok(Self {
            file,
            path,
            epoch,
            sequence: 0,
        })
    }

    pub fn commit_hook(&mut self, line: &str) -> io::Result<()> {
        let path = self.path.with_extension("hooks.jsonl");
        let mut file = OpenOptions::new()
            .append(true)
            .create(true)
            .mode(0o600)
            .open(path)?;
        writeln!(file, "{line}")?;
        file.sync_data()
    }

    /// Persist the provider line before an event can cite it. This is a
    /// per-process evidence file, with no reconnect or replay API.
    pub fn commit(
        &mut self,
        line: &str,
        method: &str,
        native_id: Option<&str>,
    ) -> io::Result<Value> {
        self.file.write_all(line.as_bytes())?;
        self.file.write_all(b"\n")?;
        self.file.sync_data()?;
        self.sequence += 1;
        let mut provenance = json!({
            "sourceKind": "provider-jsonrpc",
            "sourceEpoch": format!("ep_{}", self.epoch),
            "rawRecordId": format!("raw_{:06}", self.sequence),
            "sourceCursor": {"nativeSequence": self.sequence.to_string()},
            "nativeType": method,
            "rawSha256": format!("{:x}", Sha256::digest(line.as_bytes())),
            "normalizer": {"name": DRIVER, "version": VERSION}
        });
        if let Some(id) = native_id {
            provenance["nativeId"] = json!(id);
        }
        Ok(provenance)
    }
}

pub fn thread_start(dispatch: &Dispatch) -> Value {
    let driver = &dispatch.driver;
    let config = driver
        .get("modelReasoningEffort")
        .map(|effort| json!({"model_reasoning_effort": effort}));
    json!({
        "model": driver["model"], "modelProvider": null, "cwd": dispatch.cwd,
        "approvalPolicy": "never", "sandbox": driver["sandboxMode"], "config": config,
        "baseInstructions": null, "developerInstructions": driver["developerInstructions"],
        "experimentalRawEvents": false
    })
}

pub fn thread_resume(dispatch: &Dispatch, thread_id: &str) -> Value {
    let mut params = thread_start(dispatch);
    params["threadId"] = json!(thread_id);
    params["history"] = Value::Null;
    params["path"] = Value::Null;
    // The whole conversation in one frame can pass the client's frame limit.
    params["excludeTurns"] = Value::Bool(true);
    params
}

pub fn error_code(error: &Value) -> Option<&str> {
    let data = &error["data"];
    data.as_str().or_else(|| data["code"].as_str())
}

pub fn is_missing_thread(error: &Value, message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    error_code(error) == Some("thread_missing")
        || message.contains("not found")
        || message.contains("no rollout found")
}

pub fn input_parts(text: &str, images: impl IntoIterator<Item = impl AsRef<str>>) -> Vec<Value> {
    let mut parts = Vec::new();
    if !text.is_empty() {
        parts.push(json!({"type": "text", "text": text, "text_elements": []}));
    }
    parts.extend(
        images
            .into_iter()
            .map(|path| json!({"type": "localImage", "path": path.as_ref()})),
    );
    parts
}

pub fn turn_start(
    dispatch: &Dispatch,
    thread_id: &str,
    text: &str,
    images: &[String],
    output_schema: Option<&Value>,
) -> Value {
    let driver = &dispatch.driver;
    let sandbox = match driver["sandboxMode"].as_str() {
        Some("read-only") => Some("readOnly"),
        Some("workspace-write") => Some("workspaceWrite"),
        Some("danger-full-access") => Some("dangerFullAccess"),
        _ => None,
    };
    json!({
        "threadId": thread_id, "cwd": dispatch.cwd,
        "input": input_parts(text, images.iter().chain(&dispatch.default_images)),
        "approvalPolicy": "never", "sandboxPolicy": sandbox.map(|kind| json!({"type": kind})),
        "model": driver["model"], "effort": driver["modelReasoningEffort"],
        "summary": null, "outputSchema": output_schema
    })
}
