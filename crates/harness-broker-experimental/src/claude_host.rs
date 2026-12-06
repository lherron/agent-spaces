//! A single stock Claude process on an HRC-owned terminal lease.
use std::{
    fs, io,
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    time::Duration,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tokio::{
    net::UnixListener,
    sync::mpsc,
    task::JoinHandle,
    time::{Instant, sleep, timeout},
};

use crate::{
    claude_tmux::Pane,
    presentation::{self, Fence, Notice, Supervisor, quote},
    protocol::{Dispatch, Terminal},
};

const HOOK_EVENTS: &[&str] = &[
    "SessionStart",
    "UserPromptSubmit",
    "MessageDisplay",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PermissionRequest",
    "Stop",
    "Notification",
    "SubagentStop",
    "SessionEnd",
];

const POLL: Duration = Duration::from_millis(100);
const IO_LIMIT: Duration = Duration::from_secs(2);
const HUMAN_IDLE_MS: u64 = 3000;
const HUMAN_WINDOW_LIMIT: Duration = Duration::from_secs(90);

pub struct Host {
    root: PathBuf,
    terminal: ClaudeTerminal,
    pub surface: Value,
    pub pid: Option<u32>,
    pub notices: mpsc::Receiver<Notice>,
    events: Option<JoinHandle<()>>,
    hooks: JoinHandle<()>,
    guarded_input: bool,
    blocked_since: Option<Instant>,
    last_empty_input: bool,
    interrupt_restore_until: Option<Instant>,
}

enum ClaudeTerminal {
    Hrcpty(Supervisor),
    Tmux(Pane),
}

pub enum Delivery {
    Held,
    Written,
    Uncertain(io::Error),
}

impl Host {
    pub async fn start(dispatch: &Dispatch, lease: &Terminal) -> io::Result<Self> {
        let root = fs::canonicalize("/tmp")?.join(format!("hb-{}", uuid::Uuid::new_v4().simple()));
        let (tx, notices) = mpsc::channel(128);
        let (terminal, surface) = match lease {
            Terminal::Hrcpty(socket) => (
                ClaudeTerminal::Hrcpty(Supervisor::open(Path::new(socket)).await?),
                json!({"kind":"hrcpty-socket","socketPath":socket}),
            ),
            Terminal::Tmux(lease) => (
                ClaudeTerminal::Tmux(Pane::open(lease).await?),
                presentation::surface(lease),
            ),
        };
        fs::DirBuilder::new().mode(0o700).create(&root)?;
        let mut host = Self {
            root,
            terminal,
            surface,
            pid: None,
            notices,
            events: None,
            hooks: tokio::spawn(async {}),
            guarded_input: false,
            blocked_since: None,
            last_empty_input: false,
            interrupt_restore_until: None,
        };
        let path = host.root.join("hook.sock");
        let listener = UnixListener::bind(&path)?;
        let fence = Fence {
            invocation: dispatch.invocation_id.clone(),
            runtime: dispatch.env.get("HARNESS_BROKER_RUNTIME_ID").cloned(),
            path: path.clone(),
        };
        host.hooks = tokio::spawn(presentation::listen(listener, tx.clone(), fence, true));
        let mut launch = launch(dispatch, &path)?;
        match &host.terminal {
            ClaudeTerminal::Hrcpty(supervisor) => {
                let (_, hello) = supervisor.connect_with_hello().await?;
                host.guarded_input = hello["capabilities"]
                    .as_array()
                    .is_some_and(|caps| caps.iter().any(|cap| cap == "inputIfIdle"));
                let mut events = supervisor.events().await?;
                host.events = Some(tokio::spawn(async move {
                    while let Ok(Some(line)) = events.next_line().await {
                        if let Ok(frame) = serde_json::from_str::<Value>(&line)
                            && frame["method"] == "child.exited"
                        {
                            let _ = tx.send(Notice::Control(frame)).await;
                            return;
                        }
                    }
                    let _ = tx
                        .send(Notice::Control(json!({"method":"lease.closed"})))
                        .await;
                }));
                launch["cols"] = hello["size"]["cols"].clone();
                launch["rows"] = hello["size"]["rows"].clone();
                if let Some(token) = read_setup_token()? {
                    launch["env"]["CLAUDE_CODE_OAUTH_TOKEN"] = Value::String(token);
                }
                let child = supervisor.call("spawn", launch).await?;
                host.pid = child["pid"]
                    .as_u64()
                    .and_then(|pid| u32::try_from(pid).ok());
            }
            ClaudeTerminal::Tmux(pane) => {
                launch["claudeSetupToken"] = json!(true);
                if let Some(prompts) = &dispatch.launch {
                    launch["prompts"] = prompts.clone();
                }
                let launch_file = host.root.join("claude.launch.json");
                fs::write(&launch_file, serde_json::to_vec(&launch)?)?;
                let script = format!(
                    "exec {} tmux-launch --launch-file {}",
                    quote(&presentation::helper()?),
                    quote(&launch_file.to_string_lossy())
                );
                pane.launch(&host.root, &script).await?;
            }
        }
        Ok(host)
    }

    async fn call(&self, method: &str, params: Value) -> io::Result<Value> {
        let ClaudeTerminal::Hrcpty(supervisor) = &self.terminal else {
            return Err(io::Error::other(
                "This Claude terminal has no hrcpty supervisor",
            ));
        };
        timeout(IO_LIMIT, supervisor.call(method, params)).await?
    }

    async fn input(&self, text: &str, if_idle: bool) -> io::Result<Value> {
        let mut params = json!({"bytes":STANDARD.encode(text)});
        if if_idle {
            params["ifIdleMs"] = json!(HUMAN_IDLE_MS);
        }
        self.call("input", params).await
    }

    async fn input_box(&self) -> io::Result<Option<InputBox>> {
        let capture = self.call("capture", json!({})).await?;
        let cursor = &capture["cursor"];
        let Some(y) = cursor["y"].as_u64() else {
            return Ok(None);
        };
        let rows: Vec<_> = capture["text"]
            .as_str()
            .unwrap_or_default()
            .split('\n')
            .collect();
        let y = y as usize;
        let Some((row, after_prompt)) = rows.get(..=y).and_then(|rows| {
            rows.iter()
                .enumerate()
                .rev()
                .take_while(|(_, line)| !line.starts_with('─'))
                .find_map(|(row, line)| {
                    line.trim_start()
                        .strip_prefix('❯')
                        .and_then(|tail| tail.strip_prefix([' ', '\u{a0}']))
                        .map(|tail| (row, tail))
                })
        }) else {
            return Ok(None);
        };
        // Claude also uses the arrow for a numbered option in a dialog.
        if after_prompt.split_once('.').is_some_and(|(number, _)| {
            !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
        }) && cursor["x"] != 2
        {
            return Ok(None);
        }
        let mut empty = row == y && cursor["x"] == 2 && after_prompt.trim().is_empty();
        if !empty && row == y && cursor["x"] == 2 {
            let styled = self
                .call("capture", json!({"styled":true,"rows":true}))
                .await?;
            if styled["layout"] == "styled-rows" {
                empty = styled["text"]
                    .as_str()
                    .and_then(|text| text.split('\n').nth(y))
                    .and_then(|line| line.split_once('❯'))
                    .is_some_and(|(_, tail)| tail.contains("\x1b[2m"));
            }
        }
        Ok(Some(InputBox { empty, row }))
    }

    pub async fn deliver(&mut self, body: &str, steer: bool) -> Delivery {
        if let ClaudeTerminal::Tmux(pane) = &self.terminal {
            return pane.deliver(&self.root, body, steer).await;
        }
        let Ok(Some(input)) = self.input_box().await else {
            self.last_empty_input = false;
            return Delivery::Held;
        };
        let now = Instant::now();
        if let Some(until) = self.interrupt_restore_until {
            if now < until {
                if !input.empty {
                    if let Err(error) = self.input("\x15", false).await {
                        return Delivery::Uncertain(error);
                    }
                    self.interrupt_restore_until = None;
                }
                return Delivery::Held;
            }
            self.interrupt_restore_until = None;
        }
        let waited = now.duration_since(*self.blocked_since.get_or_insert(now));
        let had_empty_input = std::mem::replace(&mut self.last_empty_input, input.empty);
        if !self.guarded_input && steer && !(input.empty && had_empty_input) {
            return Delivery::Held;
        }
        let guarded = self.guarded_input && waited < HUMAN_WINDOW_LIMIT;
        if guarded && !input.empty {
            let Ok(status) = self.call("status", json!({})).await else {
                return Delivery::Held;
            };
            if status["humanIdleMs"]
                .as_u64()
                .is_none_or(|idle| idle < 30_000)
            {
                return Delivery::Held;
            }
        }
        let text = body
            .replace("\x1b[200~", "")
            .replace("\x1b[201~", "")
            .replace("\r\n", "\n")
            .replace('\r', "\n");
        let paste = format!("\x1b[200~{text}\x1b[201~");
        let write = if steer { format!("{paste}\r") } else { paste };
        match self.input(&write, guarded).await {
            Ok(value) if value["written"] == 0 => return Delivery::Held,
            Ok(_) => self.blocked_since = None,
            Err(error) => return Delivery::Uncertain(error),
        }
        if !steer {
            // Claude submits only after its editor has rendered the bracketed text.
            let rendered = timeout(Duration::from_secs(2), async {
                loop {
                    if self.input_box().await?.is_some_and(|input| !input.empty) {
                        return Ok::<_, io::Error>(());
                    }
                    let capture = self.call("capture", json!({})).await?;
                    let last_line = text.lines().last().unwrap_or_default().trim();
                    let editor = capture["text"]
                        .as_str()
                        .unwrap_or_default()
                        .split('\n')
                        .skip(input.row)
                        .take_while(|line| !line.starts_with('─'))
                        .collect::<Vec<_>>()
                        .join("\n");
                    if !last_line.is_empty()
                        && (editor.contains(last_line) || editor.contains("[Pasted text #"))
                    {
                        return Ok(());
                    }
                    sleep(POLL).await;
                }
            })
            .await;
            match rendered {
                Ok(Ok(())) => {}
                Ok(Err(error)) => return Delivery::Uncertain(error),
                Err(error) => return Delivery::Uncertain(error.into()),
            }
            if let Err(error) = self.input("\r", false).await {
                return Delivery::Uncertain(error);
            }
        }
        Delivery::Written
    }

    pub async fn interrupt(&mut self) -> io::Result<()> {
        if let ClaudeTerminal::Tmux(pane) = &self.terminal {
            return pane.interrupt().await;
        }
        self.call("interrupt", json!({})).await?;
        self.interrupt_restore_until = Some(Instant::now() + Duration::from_secs(8));
        Ok(())
    }

    pub async fn stop(&mut self, grace: Duration) -> io::Result<Value> {
        if matches!(&self.terminal, ClaudeTerminal::Tmux(_)) {
            // HRC closes the leased pane and its tmux server after worker drain.
            return Ok(Value::Null);
        }
        let mut status = self.call("status", json!({})).await?;
        if status["child"]["state"] == "running" {
            let _ = self.call("signal", json!({"signal":"TERM"})).await;
            let deadline = Instant::now() + grace;
            let mut killed = false;
            loop {
                status = self.call("status", json!({})).await?;
                if status["child"]["state"] != "running" {
                    break;
                }
                if Instant::now() >= deadline {
                    if killed {
                        return Err(io::Error::other("Claude process still running after KILL"));
                    }
                    self.call("signal", json!({"signal":"KILL"})).await?;
                    killed = true;
                }
                sleep(POLL).await;
            }
        }
        Ok(status["child"].clone())
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        if let Some(events) = &self.events {
            events.abort();
        }
        self.hooks.abort();
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct InputBox {
    empty: bool,
    row: usize,
}

fn read_setup_token() -> io::Result<Option<String>> {
    let home = std::env::home_dir()
        .ok_or_else(|| io::Error::other("Cannot resolve home directory for Claude setup token"))?;
    let path = home.join(".config/praesidium/claude-oauth-token");
    let contents = match fs::read_to_string(&path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(io::Error::other(format!(
                "Cannot read Claude setup token file: {}",
                path.display()
            )));
        }
    };
    let token = contents.trim();
    if token.is_empty() || token.contains(['\0', '\r', '\n']) {
        return Err(io::Error::other(format!(
            "Invalid Claude setup token file: {}",
            path.display()
        )));
    }
    Ok(Some(token.to_owned()))
}

fn launch(dispatch: &Dispatch, socket: &Path) -> io::Result<Value> {
    let helper = quote(&presentation::helper()?);
    let quoted_socket = quote(&socket.to_string_lossy());
    let mut hooks = serde_json::Map::new();
    for event in HOOK_EVENTS {
        let decision = matches!(*event, "Stop" | "PostToolUse");
        let subcommand = if decision {
            "claude-hook-decision"
        } else {
            "claude-hook"
        };
        let command = format!("{helper} {subcommand} --socket {quoted_socket}");
        let mut entry = json!({"hooks":[{"type":"command","command":command}]});
        if matches!(*event, "PreToolUse" | "PostToolUse") {
            entry["matcher"] = json!("*");
        }
        hooks.insert((*event).into(), json!([entry]));
    }
    let mut env = presentation::process_env(dispatch)?;
    env.extend([
        (
            "HARNESS_BROKER_INVOCATION_ID".into(),
            dispatch.invocation_id.clone(),
        ),
        (
            "HARNESS_BROKER_CALLBACK_SOCKET".into(),
            socket.to_string_lossy().into_owned(),
        ),
        ("HARNESS_BROKER_HOOK_EVENTS".into(), HOOK_EVENTS.join(",")),
        ("HARNESS_BROKER_HOOK_GENERATION".into(), "1".into()),
        (
            "HARNESS_BROKER_STATUSLINE_BRIDGE".into(),
            format!("{helper} claude-hook --socket {quoted_socket} --event StatusLine"),
        ),
    ]);
    let mut argv = vec![dispatch.command.clone()];
    let mut settings = serde_json::Map::new();
    let split = dispatch
        .args
        .iter()
        .position(|arg| arg == "--")
        .unwrap_or(dispatch.args.len());
    let mut args = dispatch.args[..split].iter();
    while let Some(arg) = args.next() {
        if arg == "--settings" {
            let file = args
                .next()
                .ok_or_else(|| io::Error::other("Claude --settings requires a path"))?;
            let source: serde_json::Map<String, Value> = serde_json::from_slice(&fs::read(file)?)?;
            settings.extend(source);
        } else {
            argv.push(arg.clone());
        }
    }
    settings.insert("hooks".into(), Value::Object(hooks));
    let settings_path = socket.with_extension("settings.json");
    fs::write(&settings_path, serde_json::to_vec(&settings)?)?;
    argv.extend([
        "--settings".into(),
        settings_path.to_string_lossy().into_owned(),
    ]);
    argv.extend_from_slice(&dispatch.args[split..]);
    Ok(json!({"argv":argv,"env":env,"cwd":dispatch.cwd}))
}
