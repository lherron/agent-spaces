//! HRC leases the terminal. The worker hosts provider RPC and uses the
//! release's existing stock TUI and launch helpers for presentation.
use std::{
    env, fs, io,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines},
    net::{UnixListener, UnixStream},
    process::{Child, Command},
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::{sleep, timeout},
};

use crate::protocol::{self, Dispatch, Terminal};

pub enum Notice {
    Hook(Value, oneshot::Sender<io::Result<Option<Value>>>),
    Control(Value),
    Diagnostic(&'static str, String, Value),
}

pub struct Presentation {
    root: PathBuf,
    pub socket: PathBuf,
    token: PathBuf,
    rollout: PathBuf,
    pub surface: Value,
    pub notices: mpsc::Receiver<Notice>,
    tasks: Vec<JoinHandle<()>>,
    supervisor: Option<Supervisor>,
    pane: Option<Value>,
}

impl Presentation {
    pub async fn start(dispatch: &Dispatch, lease: &Terminal) -> io::Result<(Self, Option<Child>)> {
        let helper = helper()?;
        let root = fs::canonicalize("/tmp")?.join(format!("hb-{}", uuid::Uuid::new_v4().simple()));
        fs::DirBuilder::new().recursive(false).create(&root)?;
        let (tx, notices) = mpsc::channel(128);
        let mut host = Self {
            socket: root.join("app.sock"),
            token: root.join("thread.attach"),
            rollout: root.join("thread.rollout"),
            root,
            surface: Value::Null,
            notices,
            tasks: Vec::new(),
            supervisor: None,
            pane: None,
        };
        fs::set_permissions(&host.root, fs::Permissions::from_mode(0o700))?;
        let control = host.root.join("control.sock");
        let hook = host.root.join("hook.sock");
        let runtime_id = dispatch.env.get("HARNESS_BROKER_RUNTIME_ID");
        for (path, hooks) in [(&control, false), (&hook, true)] {
            let listener = UnixListener::bind(path)?;
            let fence = Fence {
                invocation: dispatch.invocation_id.clone(),
                runtime: runtime_id.cloned(),
                path: path.clone(),
            };
            host.tasks
                .push(tokio::spawn(listen(listener, tx.clone(), fence, hooks)));
        }
        let bridge = host.root.join("codex-hook.ts");
        let hook_line = format!(
            "exec {} codex-hook --socket {}",
            quote(&helper),
            quote(&hook.to_string_lossy())
        );
        fs::write(
            &bridge,
            format!(
                "#!/usr/bin/env bun\nconst child = Bun.spawn(['/bin/sh', '-lc', {}], {{stdin:'inherit', stdout:'inherit', stderr:'inherit'}})\nprocess.exit(await child.exited)\n",
                json!(hook_line)
            ),
        )?;
        let tui_env = process_env(dispatch)?;
        let mut hook_env = tui_env.clone();
        hook_env.extend([
            (
                "HRC_LAUNCH_HOOK_CLI".into(),
                bridge.to_string_lossy().into_owned(),
            ),
            (
                "HARNESS_BROKER_INVOCATION_ID".into(),
                dispatch.invocation_id.clone(),
            ),
            (
                "HARNESS_BROKER_CALLBACK_SOCKET".into(),
                hook.to_string_lossy().into_owned(),
            ),
            ("HARNESS_BROKER_HOOK_GENERATION".into(), "1".into()),
        ]);
        let mut argv = vec![helper.clone(), "codex-tui-wrapper".into()];
        if matches!(lease, Terminal::Hrcpty(_)) {
            argv.extend([
                "--attach-only".into(),
                "--rollout-marker".into(),
                host.rollout.to_string_lossy().into_owned(),
            ]);
        }
        argv.extend([
            "--command".into(),
            dispatch.command.clone(),
            "--socket".into(),
            host.socket.to_string_lossy().into_owned(),
            "--attach-token".into(),
            host.token.to_string_lossy().into_owned(),
            "--control-socket".into(),
            control.to_string_lossy().into_owned(),
            "--invocation-id".into(),
            dispatch.invocation_id.clone(),
        ]);
        if let Some(runtime_id) = runtime_id {
            argv.extend(["--runtime-id".into(), runtime_id.clone()]);
        }
        for (key, flag) in [
            ("model", "--tui-model"),
            ("modelReasoningEffort", "--tui-reasoning-effort"),
        ] {
            if let Some(value) = dispatch.driver[key]
                .as_str()
                .filter(|value| !value.is_empty())
            {
                argv.extend([flag.into(), value.into()]);
            }
        }

        let child = match lease {
            Terminal::Tmux(lease) => {
                host.surface = surface(lease);
                host.pane = Some(lease.clone());
                let launch_file = host.root.join("launch.json");
                fs::write(
                    &launch_file,
                    serde_json::to_vec(&json!({
                        "argv":argv, "cwd":dispatch.cwd, "env":hook_env
                    }))?,
                )?;
                let script = format!(
                    "exec {} tmux-launch --launch-file {}",
                    quote(&helper),
                    quote(&launch_file.to_string_lossy())
                );
                paste(lease, &script).await?;
                None
            }
            Terminal::Hrcpty(socket) => {
                let supervisor = Supervisor::open(Path::new(socket)).await?;
                let child = Command::new(&dispatch.command)
                    .args([
                        "app-server",
                        "--listen",
                        &format!("unix://{}", host.socket.display()),
                    ])
                    .current_dir(&dispatch.cwd)
                    .env_clear()
                    .envs(hook_env)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .kill_on_drop(true)
                    .spawn()?;
                let events = supervisor.events().await?;
                host.tasks.push(tokio::spawn(supervisor.clone().attach_loop(
                    events,
                    json!({"argv":argv,"cwd":dispatch.cwd,"env":tui_env}),
                    tx,
                )));
                host.surface = json!({"kind":"hrcpty-socket","socketPath":socket});
                host.supervisor = Some(supervisor);
                Some(child)
            }
        };
        let root = host.root.clone();
        host.tasks.push(tokio::spawn(async move {
            loop {
                sleep(Duration::from_secs(600)).await;
                if let Ok(entries) = fs::read_dir(&root) {
                    for entry in entries.flatten() {
                        if entry.file_type().is_ok_and(|kind| kind.is_file())
                            && let Ok(file) = fs::File::open(entry.path())
                        {
                            let _ = file.set_modified(std::time::SystemTime::now());
                        }
                    }
                }
            }
        }));
        Ok((host, child))
    }

    pub fn provider_pid(&self) -> Option<u32> {
        fs::read_to_string(self.socket.with_extension("sock.pid"))
            .ok()?
            .trim()
            .parse()
            .ok()
    }

    pub fn publish_thread(&self, thread: &str, rollout: Option<&str>) -> io::Result<()> {
        if let Some(rollout) = rollout {
            fs::write(&self.rollout, format!("{rollout}\n"))?;
        }
        let staged = self.token.with_extension("next");
        fs::write(&staged, format!("{thread}\n"))?;
        fs::rename(staged, &self.token)
    }

    pub async fn stop(&mut self) {
        for task in self.tasks.drain(..) {
            task.abort();
            let _ = task.await;
        }
        if let Some(supervisor) = &self.supervisor {
            let _ = timeout(
                Duration::from_secs(2),
                supervisor.call("signal", json!({"signal":"TERM"})),
            )
            .await;
        } else if let Some(pane) = &self.pane
            && let Ok((socket, pane)) = tmux_target(pane).await
        {
            let _ = Command::new("tmux")
                .args(["-S", socket, "send-keys", "-t", pane, "C-c"])
                .output()
                .await;
        }
    }
}

impl Drop for Presentation {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

pub fn helper() -> io::Result<String> {
    if let Some(root) = env::var_os("ASP_RELEASE_ROOT") {
        let root = PathBuf::from(root).canonicalize()?;
        let executable = env::current_exe()?.canonicalize()?;
        let libexec = root.join("libexec");
        if executable.parent() != Some(libexec.as_path()) {
            return Err(io::Error::other(
                "ASP release root disagrees with the executing worker",
            ));
        }
        return Ok(libexec
            .join("harness-broker")
            .to_string_lossy()
            .into_owned());
    }
    let executable = env::current_exe()?.canonicalize()?;
    if protocol::release_info()?.is_some()
        && let Some(libexec) = executable.parent().filter(|path| path.ends_with("libexec"))
    {
        return Ok(libexec
            .join("harness-broker")
            .to_string_lossy()
            .into_owned());
    }
    let source = executable
        .ancestors()
        .map(|dir| dir.join("harness/harness-broker/bin/harness-broker.js"))
        .find(|path| path.is_file())
        .ok_or_else(|| io::Error::other("No Codex TUI helper alongside this development worker"))?;
    Ok(source.canonicalize()?.to_string_lossy().into_owned())
}

pub fn process_env(dispatch: &Dispatch) -> io::Result<std::collections::BTreeMap<String, String>> {
    let mut env: std::collections::BTreeMap<_, _> = env::vars()
        .filter(|(key, _)| protocol::ambient(key))
        .collect();
    if !dispatch.path_prepend.is_empty() {
        let paths = dispatch
            .path_prepend
            .iter()
            .map(PathBuf::from)
            .chain(env.get("PATH").into_iter().flat_map(env::split_paths));
        let path = env::join_paths(paths).map_err(io::Error::other)?;
        env.insert("PATH".into(), path.to_string_lossy().into_owned());
    }
    env.extend(dispatch.env.clone());
    Ok(env)
}

pub fn quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

pub fn surface(lease: &Value) -> Value {
    let mut surface = lease.clone();
    if let Some(fields) = surface.as_object_mut() {
        fields.remove("ownership");
        fields.remove("allowedOps");
    }
    surface
}

pub async fn tmux_target(lease: &Value) -> io::Result<(&str, &str)> {
    let socket = lease["socketPath"]
        .as_str()
        .ok_or_else(|| io::Error::other("Missing tmux socket"))?;
    let pane = lease["paneId"]
        .as_str()
        .ok_or_else(|| io::Error::other("Missing tmux pane"))?;
    let verify = format!(
        "{}:{}:{}",
        lease["sessionId"].as_str().unwrap_or_default(),
        lease["windowId"].as_str().unwrap_or_default(),
        pane
    );
    let output = Command::new("tmux")
        .kill_on_drop(true)
        .args([
            "-S",
            socket,
            "display-message",
            "-p",
            "-t",
            pane,
            "#{session_id}:#{window_id}:#{pane_id}",
        ])
        .output()
        .await?;
    if !output.status.success() || String::from_utf8_lossy(&output.stdout).trim() != verify {
        return Err(io::Error::other(
            "The leased tmux pane no longer matches its HRC lease",
        ));
    }
    Ok((socket, pane))
}

pub async fn paste(lease: &Value, script: &str) -> io::Result<()> {
    let (socket, pane) = tmux_target(lease).await?;
    let buffer = format!("hb-{}", uuid::Uuid::new_v4().simple());
    let mut command = Command::new("tmux");
    command.args([
        "-S",
        socket,
        "set-buffer",
        "-b",
        &buffer,
        "--",
        script,
        ";",
        "paste-buffer",
        "-d",
        "-b",
        &buffer,
        "-t",
        pane,
        ";",
        "send-keys",
        "-t",
        pane,
        "Enter",
    ]);
    let output = command.output().await?;
    if !output.status.success() {
        return Err(io::Error::other(format!(
            "tmux pane launch failed: {}",
            String::from_utf8_lossy(&output.stderr)
        )));
    }
    Ok(())
}

pub struct Fence {
    pub invocation: String,
    pub runtime: Option<String>,
    pub path: PathBuf,
}

pub async fn listen(listener: UnixListener, tx: mpsc::Sender<Notice>, fence: Fence, hooks: bool) {
    let fence = std::sync::Arc::new(fence);
    let mut connections = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            _ = connections.join_next(), if !connections.is_empty() => {}
            accepted = listener.accept(), if connections.len() < 32 => {
                let Ok((conn, _)) = accepted else { break };
                let (tx, fence) = (tx.clone(), fence.clone());
                connections.spawn(async move {
                    let _ = timeout(Duration::from_secs(5), callback(conn, tx, fence, hooks)).await;
                });
            }
        }
    }
}

async fn callback(
    mut conn: UnixStream,
    tx: mpsc::Sender<Notice>,
    fence: std::sync::Arc<Fence>,
    hooks: bool,
) -> io::Result<()> {
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 8192];
    let value = loop {
        let count = conn.read(&mut buffer).await?;
        if count == 0 || bytes.len() > 1024 * 1024 {
            return conn.write_all(b"err").await;
        }
        bytes.extend_from_slice(&buffer[..count]);
        if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
            break value;
        }
    };
    if value["invocationId"] != fence.invocation
        || fence
            .runtime
            .as_ref()
            .is_some_and(|runtime| value["runtimeId"] != *runtime)
        || value["callbackSocket"] != fence.path.to_string_lossy().as_ref()
        || hooks && value["generation"] != 1
    {
        return conn.write_all(b"ok").await;
    }
    let decision = if hooks {
        let (committed, receipt) = oneshot::channel();
        tx.send(Notice::Hook(value, committed))
            .await
            .map_err(io::Error::other)?;
        match receipt.await {
            Ok(Ok(decision)) => decision,
            _ => return conn.write_all(b"err").await,
        }
    } else {
        tx.send(Notice::Control(value))
            .await
            .map_err(io::Error::other)?;
        None
    };
    match decision {
        Some(decision) => conn.write_all(&serde_json::to_vec(&decision)?).await,
        None => conn.write_all(b"ok").await,
    }
}

#[derive(Clone)]
pub struct Supervisor {
    socket: PathBuf,
    token: String,
}

pub type OpsStream = Lines<BufReader<UnixStream>>;

impl Supervisor {
    pub async fn open(socket: &Path) -> io::Result<Self> {
        let token = fs::read_to_string(socket.with_file_name("attach.token"))?
            .trim()
            .to_owned();
        let supervisor = Self {
            socket: socket.into(),
            token,
        };
        drop(supervisor.connect().await?);
        Ok(supervisor)
    }

    pub async fn connect(&self) -> io::Result<OpsStream> {
        self.connect_with_hello().await.map(|(stream, _)| stream)
    }

    pub async fn connect_with_hello(&self) -> io::Result<(OpsStream, Value)> {
        let conn = UnixStream::connect(&self.socket).await?;
        let mut conn = BufReader::new(conn).lines();
        let hello = rpc(&mut conn, 1, "hello", json!({"token":self.token})).await?;
        if hello["protocol"] != "hrc-pty/1" {
            return Err(io::Error::other("Unsupported hrcpty protocol"));
        }
        Ok((conn, hello))
    }

    pub async fn events(&self) -> io::Result<OpsStream> {
        let mut conn = self.connect().await?;
        rpc(&mut conn, 2, "events", json!({})).await?;
        Ok(conn)
    }

    pub async fn call(&self, method: &str, params: Value) -> io::Result<Value> {
        rpc(&mut self.connect().await?, 2, method, params).await
    }

    async fn attach_loop(self, mut events: OpsStream, spawn: Value, tx: mpsc::Sender<Notice>) {
        // The subscription is live before status so an early writer cannot be missed.
        if self
            .call("status", json!({}))
            .await
            .is_ok_and(|status| status["clients"]["readWrite"].as_u64().unwrap_or(0) > 0)
        {
            self.spawn_if_needed(&spawn, &tx).await;
        }
        while let Ok(Some(line)) = events.next_line().await {
            let Ok(frame) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if frame["method"] == "client.attached" && frame["params"]["readOnly"] == false {
                self.spawn_if_needed(&spawn, &tx).await;
            }
        }
        let _ = tx
            .send(Notice::Diagnostic(
                "warn",
                "hrc-pty events subscription closed".into(),
                json!({}),
            ))
            .await;
    }

    async fn spawn_if_needed(&self, params: &Value, tx: &mpsc::Sender<Notice>) {
        let notice = match self.call("status", json!({})).await {
            Ok(status) if status["child"]["state"] == "running" => return,
            _ => match self.call("spawn", params.clone()).await {
                Ok(result) => Notice::Diagnostic(
                    "info",
                    "Codex TUI spawned for a read-write attach".into(),
                    result,
                ),
                Err(err) if err.to_string().contains("child_alive") => return,
                Err(err) => Notice::Diagnostic(
                    "error",
                    "Codex TUI spawn failed".into(),
                    json!({"message":err.to_string()}),
                ),
            },
        };
        let _ = tx.send(notice).await;
    }
}

pub async fn rpc(conn: &mut OpsStream, id: u64, method: &str, params: Value) -> io::Result<Value> {
    let mut request =
        serde_json::to_vec(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
    request.push(b'\n');
    conn.get_mut().get_mut().write_all(&request).await?;
    loop {
        let line = conn
            .next_line()
            .await?
            .ok_or_else(|| io::Error::other("hrc-pty closed the ops connection"))?;
        let frame: Value = serde_json::from_str(&line)?;
        if frame["id"] == id {
            return frame
                .get("result")
                .cloned()
                .ok_or_else(|| io::Error::other(format!("hrc-pty {method}: {}", frame["error"])));
        }
    }
}

pub async fn websocket(path: &Path) -> io::Result<tokio_tungstenite::WebSocketStream<UnixStream>> {
    loop {
        match UnixStream::connect(path).await {
            Ok(conn) => {
                return tokio_tungstenite::client_async("ws://localhost/", conn)
                    .await
                    .map(|(socket, _)| socket)
                    .map_err(io::Error::other);
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                ) =>
            {
                sleep(Duration::from_millis(50)).await
            }
            Err(error) => return Err(error),
        }
    }
}
