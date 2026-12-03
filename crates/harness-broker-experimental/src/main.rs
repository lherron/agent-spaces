mod codex;
mod events;
mod protocol;

use std::{
    io::{self, BufRead, Write},
    os::unix::process::ExitStatusExt,
    process::ExitStatus,
    time::Duration,
};

use chrono::{SecondsFormat, Utc};
use serde_json::{Value, json};
use tokio::{
    signal::unix::{SignalKind, signal},
    sync::mpsc,
    time::{Instant, sleep_until},
};

use codex::{Codex, Transcript};
use events::{Event, Normalizer};
use protocol::{DRIVER, Dispatch, Error, VERSION, capabilities};

#[derive(Clone, Copy, PartialEq)]
enum State {
    Initialize,
    ThreadStart,
    TurnStart,
    Active,
    Ready,
    Failed,
    Exited,
    Disposed,
}

impl State {
    fn wire(self) -> &'static str {
        match self {
            Self::Initialize | Self::ThreadStart | Self::TurnStart => "starting",
            Self::Active => "turn_active",
            Self::Ready => "ready",
            Self::Failed => "failed",
            Self::Exited => "exited",
            Self::Disposed => "disposed",
        }
    }

    fn terminal(self) -> bool {
        matches!(self, Self::Failed | Self::Exited | Self::Disposed)
    }
}

struct Deadline {
    started: Instant,
    limit: Duration,
}

struct Invocation {
    dispatch: Dispatch,
    child: Option<Codex>,
    pid: u32,
    exit: Option<ExitStatus>,
    stderr_open: bool,
    transcript: Transcript,
    normalizer: Normalizer,
    state: State,
    deadline: Option<Deadline>,
    start_id: Option<Value>,
    continuation: Option<Value>,
    turn_id: Option<String>,
    observed_turn: bool,
    seq: u64,
    started_at: String,
    last_activity_at: String,
    turns_completed: u32,
}

enum Input {
    Client(Option<String>),
    Native(io::Result<Option<String>>),
    Stderr(io::Result<Option<String>>),
    Timeout,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args != ["run", "--transport", "stdio"] {
        eprintln!("Usage: harness-broker-experimental run --transport stdio");
        std::process::exit(1);
    }
    // BrokerClient closes stdin and sends SIGTERM together. Install the
    // handlers before reading a request so either path reaps the child.
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let (tx, mut rx) = mpsc::channel(16);
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if tx.blocking_send(line).is_err() {
                break;
            }
        }
    });
    let mut broker = Broker::default();
    let result = tokio::select! {
        biased;
        _ = terminate.recv() => Ok(()),
        _ = interrupt.recv() => Ok(()),
        result = broker.run(&mut rx) => result,
    };
    if let Some(invocation) = &mut broker.invocation {
        invocation.kill().await?;
    }
    result
}

#[derive(Default)]
struct Broker {
    invocation: Option<Invocation>,
}

impl Broker {
    async fn run(&mut self, input: &mut mpsc::Receiver<String>) -> io::Result<()> {
        loop {
            let next = match &mut self.invocation {
                Some(invocation) => invocation.next(input).await,
                None => Input::Client(input.recv().await),
            };
            match next {
                Input::Client(None) => return Ok(()),
                Input::Client(Some(line)) => self.request(&line).await?,
                // next() only yields these when there is an invocation.
                event => self.invocation.as_mut().unwrap().receive(event).await?,
            }
        }
    }

    async fn request(&mut self, line: &str) -> io::Result<()> {
        if line.trim().is_empty() {
            return Ok(());
        }
        let request: Value = match serde_json::from_str(line) {
            Ok(request) => request,
            Err(_) => return reply(Value::Null, Err(Error::new(-32700, "Parse error"))),
        };
        let id = request["id"].clone();
        let Some(method) = request["method"]
            .as_str()
            .filter(|_| request["jsonrpc"] == "2.0")
        else {
            return reply(Value::Null, Err(Error::new(-32600, "Invalid Request")));
        };
        if request.get("id").is_none() {
            return Ok(()); // No controller notifications are part of the subset.
        }
        if !(id.is_string() || id.is_number() || id.is_null()) {
            return reply(Value::Null, Err(Error::new(-32600, "Invalid Request")));
        }
        let params = &request["params"];
        let result =
            match method {
                "broker.hello" => protocol::hello(params),
                "invocation.start" => match Dispatch::parse(params) {
                    Ok(dispatch) if self.invocation.is_none() => {
                        match Invocation::new(dispatch, id.clone()) {
                            Ok(invocation) => {
                                // Install ownership before writing to a child pipe so
                                // transport cancellation can always reap the child.
                                let invocation = self.invocation.insert(invocation);
                                invocation.send(1, "initialize", json!({
                                "clientInfo": {"name": "harness-broker", "version": VERSION}
                            })).await?;
                                return Ok(());
                            }
                            Err(error) => Err(error),
                        }
                    }
                    Ok(_) => Err(Error::new(-32002, "Broker supports only one invocation")),
                    Err(error) => Err(error),
                },
                "invocation.snapshot" | "invocation.dispose" => {
                    self.inspect_or_dispose(method, params)?
                }
                _ => Err(Error::new(-32601, "Method not found")),
            };
        reply(id, result)
    }

    fn inspect_or_dispose(
        &mut self,
        method: &str,
        params: &Value,
    ) -> io::Result<protocol::Result<Value>> {
        let id = match protocol::string(&params["invocationId"], "params.invocationId") {
            Ok(id) => id,
            Err(error) => return Ok(Err(error)),
        };
        if method == "invocation.snapshot"
            && let Err(error) =
                protocol::optional_bool(params, "probeLiveness", "params.probeLiveness")
        {
            return Ok(Err(error));
        }
        let Some(invocation) = self
            .invocation
            .as_mut()
            .filter(|invocation| invocation.dispatch.invocation_id == id)
        else {
            return Ok(Err(Error {
                code: -32001,
                message: format!("Unknown invocation: {id}"),
                data: Some(json!({"invocationId": id})),
            }));
        };
        if method == "invocation.snapshot" {
            if params["probeLiveness"] == true {
                return Ok(Err(Error::unsupported(
                    "Active liveness probes are unsupported",
                )));
            }
            return Ok(Ok(invocation.snapshot()));
        }
        if !invocation.state.terminal() {
            let state = invocation.state.wire();
            return Ok(Err(Error {
                code: -32002,
                message: format!("Cannot dispose invocation in state: {state}"),
                data: Some(json!({"invocationId": id, "state": state})),
            }));
        }
        if invocation.state != State::Disposed {
            invocation.state = State::Disposed;
            invocation.emit(Event::new("invocation.disposed", json!({"disposed": true})))?;
        }
        Ok(Ok(json!({"disposed": true})))
    }
}

impl Invocation {
    fn new(dispatch: Dispatch, id: Value) -> protocol::Result<Self> {
        let transcript = Transcript::open(dispatch.artifact_dir.as_deref()).map_err(|err| {
            Error::new(-32007, format!("Unable to open provider transcript: {err}"))
        })?;
        let child = Codex::spawn(&dispatch)?;
        let pid = child.pid();
        let now = timestamp();
        let limit = dispatch.startup_timeout;
        Ok(Self {
            dispatch,
            child: Some(child),
            pid,
            exit: None,
            stderr_open: true,
            transcript,
            normalizer: Normalizer::default(),
            state: State::Initialize,
            deadline: Some(Deadline {
                started: Instant::now(),
                limit,
            }),
            start_id: Some(id),
            continuation: None,
            turn_id: None,
            observed_turn: false,
            seq: 0,
            started_at: now.clone(),
            last_activity_at: now,
            turns_completed: 0,
        })
    }

    async fn next(&mut self, input: &mut mpsc::Receiver<String>) -> Input {
        let Some(child) = &mut self.child else {
            return Input::Client(input.recv().await);
        };
        let timeout = async {
            match &self.deadline {
                Some(deadline) => sleep_until(deadline.started + deadline.limit).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            line = input.recv() => Input::Client(line),
            line = child.stdout.next_line() => Input::Native(line),
            line = child.stderr.next_line(), if self.stderr_open => Input::Stderr(line),
            _ = timeout => Input::Timeout,
        }
    }

    async fn receive(&mut self, input: Input) -> io::Result<()> {
        match input {
            Input::Native(Ok(Some(line))) => self.native(&line).await,
            Input::Native(Ok(None)) => self.on_exit().await,
            Input::Native(Err(error)) => {
                self.fail(Error::new(-32005, error.to_string()), json!({}))
                    .await
            }
            Input::Stderr(Ok(Some(line))) if !line.trim().is_empty() => {
                self.diagnostic("info", &line)
            }
            Input::Stderr(Ok(Some(_))) => Ok(()),
            Input::Stderr(_) => {
                self.stderr_open = false;
                Ok(())
            }
            Input::Timeout => self.timed_out().await,
            Input::Client(_) => unreachable!("client input handled by the broker"),
        }
    }

    async fn send(&mut self, id: u32, method: &str, params: Value) -> io::Result<()> {
        self.write_native(json!({"id": id, "method": method, "params": params}))
            .await
    }

    async fn write_native(&mut self, frame: Value) -> io::Result<()> {
        let child = self.child.as_mut().expect("native RPC requires a child");
        if let Err(error) = child.send(frame).await {
            return self
                .fail(Error::new(-32005, error.to_string()), json!({}))
                .await;
        }
        Ok(())
    }

    async fn native(&mut self, line: &str) -> io::Result<()> {
        if line.trim().is_empty() {
            return Ok(());
        }
        let frame: Value = match serde_json::from_str::<Value>(line) {
            Ok(frame) if frame.is_object() => frame,
            _ => {
                return self
                    .fail(
                        Error::new(-32005, "Invalid Codex JSON-RPC frame"),
                        json!({}),
                    )
                    .await;
            }
        };
        if let Some(method) = frame["method"].as_str() {
            let params = &frame["params"];
            let provenance = match self
                .transcript
                .commit(line, method, events::native_id(params))
            {
                Ok(provenance) => provenance,
                Err(err) => {
                    return self
                        .fail(
                            Error::new(-32007, format!("Unable to commit Codex evidence: {err}")),
                            json!({}),
                        )
                        .await;
                }
            };
            if let Some(id) = frame.get("id") {
                // Interactive server requests are outside this slice. Fail
                // closed even if a provider makes one despite approval=never.
                return self.write_native(json!({"id": id, "error": {"code": -32601, "message": "Server requests are unsupported by this broker"}})).await;
            }
            return self.notification(method, params, provenance).await;
        }

        let expected_id = match self.state {
            State::Initialize => 1,
            State::ThreadStart => 2,
            State::TurnStart => 3,
            _ => return Ok(()),
        };
        if frame["id"] != expected_id {
            return Ok(());
        }
        if frame.get("error").is_some() {
            let message = frame["error"]["message"]
                .as_str()
                .unwrap_or("Codex app-server RPC failed");
            return self.fail(Error::new(-32005, message), json!({})).await;
        }
        let result = &frame["result"];
        match self.state {
            State::Initialize => self.initialized(result).await,
            State::ThreadStart => self.thread_started(result).await,
            State::TurnStart => self.delivered(result).await,
            _ => unreachable!("matched a pending native request"),
        }
    }

    async fn initialized(&mut self, result: &Value) -> io::Result<()> {
        if let Some(version) = result["protocolVersion"].as_str() {
            if !version.starts_with("codex-app-server/") {
                return self
                    .fail(
                        Error::new(
                            -32005,
                            format!("Unsupported Codex app-server protocol version: {version}"),
                        ),
                        json!({}),
                    )
                    .await;
            }
        } else if result.is_object() {
            self.diagnostic("debug", "Codex initialize response omitted protocolVersion")?;
        } else {
            return self
                .fail(
                    Error::new(-32005, "Codex initialize response was not an object"),
                    json!({}),
                )
                .await;
        }
        self.write_native(json!({"method": "initialized", "params": {}}))
            .await?;
        if self.state.terminal() {
            return Ok(());
        }
        self.state = State::ThreadStart;
        self.arm(self.dispatch.startup_timeout);
        self.send(2, "thread/start", codex::thread_start(&self.dispatch))
            .await
    }

    async fn thread_started(&mut self, result: &Value) -> io::Result<()> {
        let Some(thread_id) = result["threadId"]
            .as_str()
            .or_else(|| result["thread"]["id"].as_str())
            .filter(|id| !id.is_empty())
        else {
            return self
                .fail(
                    Error::new(
                        -32005,
                        "Codex thread id missing after app-server thread start",
                    ),
                    json!({}),
                )
                .await;
        };
        let model = result["model"]
            .as_str()
            .or_else(|| result["thread"]["model"].as_str())
            .filter(|model| !model.is_empty());
        self.normalizer.model = model
            .map(|id| json!({"id": id, "source": "provider-response"}))
            .or_else(|| {
                self.dispatch.driver["model"]
                    .as_str()
                    .filter(|model| !model.is_empty())
                    .map(|id| json!({"id": id, "source": "harness-config"}))
            });
        self.emit(Event::new("invocation.started", json!({
            "pid": self.pid, "command": self.dispatch.command, "args": self.dispatch.args, "cwd": self.dispatch.cwd
        })))?;
        let continuation = json!({"provider": "codex", "kind": "thread", "key": thread_id});
        self.continuation = Some(continuation.clone());
        self.emit(
            Event::new("continuation.updated", continuation)
                .field("provenance", broker_provenance(DRIVER, VERSION)),
        )?;
        self.emit(Event::new("invocation.ready", json!({"state": "ready"})))?;

        let id = self.dispatch.input_id.clone();
        self.emit(admission(
            "admission.requested",
            json!({"submissionId": id, "class": "exclusive",
            "origin": {"principalRef": "legacy:invocation.input"}, "turnPolicy": "open"}),
        ))?;
        self.emit(admission(
            "admission.admitted",
            json!({"submissionId": id, "class": "exclusive"}),
        ))?;
        self.emit(
            Event::new(
                "input.accepted",
                json!({"inputId": id, "disposition": "started"}),
            )
            .field("inputId", id.as_str()),
        )?;
        self.emit(
            Event::new(
                "user.message",
                json!({"content": self.dispatch.text, "inputId": id, "role": "user"}),
            )
            .field("inputId", id.as_str())
            .field("driver", json!({"kind": DRIVER, "rawType": "broker.input"})),
        )?;

        self.state = State::TurnStart;
        self.arm(self.dispatch.turn_timeout);
        self.send(
            3,
            "turn/start",
            codex::turn_start(&self.dispatch, thread_id),
        )
        .await
    }

    async fn delivered(&mut self, result: &Value) -> io::Result<()> {
        let Some(turn_id) = result["turn"]["id"].as_str().filter(|id| !id.is_empty()) else {
            return self
                .fail(
                    Error::new(-32005, "Codex turn/start response did not carry turn.id"),
                    json!({}),
                )
                .await;
        };
        self.turn_id = Some(turn_id.to_owned());
        self.state = State::Active;
        let input_id = self.dispatch.input_id.clone();
        // This is the delivery bracket, derived from a successful start RPC.
        // The separate, committed turn/started notification establishes the
        // native observation and is never projected as a second bracket.
        self.emit(
            Event::new(
                "turn.started",
                json!({
                    "turnId": turn_id, "source": "broker-delivery", "inputId": input_id
                }),
            )
            .field("turnId", turn_id)
            .field("inputId", input_id.as_str())
            .field("provenance", broker_provenance(DRIVER, VERSION)),
        )?;
        self.emit(
            admission(
                "submission.executed",
                json!({"submissionId": input_id, "turnId": turn_id}),
            )
            .field("turnId", turn_id)
            .field("inputId", input_id.as_str()),
        )?;
        if let Some(id) = self.start_id.take() {
            reply(
                id,
                Ok(json!({"invocationId": self.dispatch.invocation_id,
                "state": self.state.wire(), "capabilities": capabilities()})),
            )?;
        }
        Ok(())
    }

    async fn notification(
        &mut self,
        method: &str,
        params: &Value,
        provenance: Value,
    ) -> io::Result<()> {
        if method == "error" {
            return self.provider_error(params, provenance).await;
        }
        if method == "turn/started" {
            let observed = events::turn_id(params);
            if self.state != State::Active
                || observed.is_none()
                || observed != self.turn_id.as_deref()
            {
                return self
                    .fail(
                        Error::new(
                            -32005,
                            "Codex turn/started did not match the acknowledged turn",
                        ),
                        json!({}),
                    )
                    .await;
            }
            self.observed_turn = true;
            return Ok(());
        }
        if self.state != State::Active || !self.observed_turn {
            return Ok(());
        }
        if events::turn_id(params).is_some_and(|id| Some(id) != self.turn_id.as_deref()) {
            return Ok(());
        }

        for mut event in self.normalizer.notifications(method, params, &provenance) {
            let terminal = event.kind.starts_with("turn.");
            if terminal {
                event = event.field("inputId", self.dispatch.input_id.as_str());
            }
            if event.kind == "turn.completed" {
                self.turns_completed += 1;
            }
            self.emit(event)?;
            if terminal {
                self.state = State::Ready;
                self.deadline = None;
                self.report_transcript()?;
            }
        }
        Ok(())
    }

    async fn provider_error(&mut self, params: &Value, provenance: Value) -> io::Result<()> {
        let message = params["message"]
            .as_str()
            .or_else(|| params["error"]["message"].as_str())
            .unwrap_or("Codex app-server error");
        let code = params["code"]
            .as_str()
            .or_else(|| params["error"]["codexErrorInfo"].as_str())
            .unwrap_or("codex_app_server_error");
        let mut fields = json!({"message": message, "code": code});
        if let Some(retryable) = params["willRetry"].as_bool() {
            fields["retryable"] = json!(retryable);
        }
        let diagnostic = Event::new(
            "diagnostic",
            json!({
                "source": "driver", "level": "error", "message": message
            }),
        )
        .field("driver", json!({"kind": DRIVER, "rawType": "error"}))
        .field("provenance", provenance.clone());
        self.emit(diagnostic)?;
        if params["willRetry"] == true && self.start_id.is_none() {
            return Ok(());
        }
        if self.state == State::Active {
            let turn_id = self.turn_id.as_deref().expect("active turn has an id");
            fields["turnId"] = json!(turn_id);
            fields["status"] = json!("failed");
            self.emit(
                Event::new("turn.failed", fields)
                    .field("turnId", turn_id)
                    .field("inputId", self.dispatch.input_id.as_str())
                    .field("driver", json!({"kind": DRIVER, "rawType": "error"}))
                    .field("provenance", provenance),
            )?;
            self.state = State::Ready;
            self.deadline = None;
            return self.report_transcript();
        }
        self.fail(Error::new(-32005, message), fields).await
    }

    fn arm(&mut self, limit: Duration) {
        self.deadline = Some(Deadline {
            started: Instant::now(),
            limit,
        });
    }

    async fn timed_out(&mut self) -> io::Result<()> {
        let deadline = self.deadline.take().expect("timer was armed");
        match self.state {
            State::Initialize | State::ThreadStart => {
                let stage = if self.state == State::Initialize {
                    "initialize"
                } else {
                    "thread-start"
                };
                let elapsed_ms = deadline.started.elapsed().as_millis() as u64;
                let message = format!("Startup timed out in {stage} after {elapsed_ms} ms");
                self.fail(Error::new(-32006, message), json!({
                    "code": "Timeout", "stage": stage, "elapsedMs": elapsed_ms, "timeoutMs": deadline.limit.as_millis() as u64
                })).await
            }
            _ => {
                self.fail(
                    Error::new(-32006, "Turn timed out"),
                    json!({"code": "Timeout"}),
                )
                .await
            }
        }
    }

    async fn fail(&mut self, error: Error, mut payload: Value) -> io::Result<()> {
        self.fail_active_turn(&error.message, payload["code"].as_str())?;
        if self.state == State::TurnStart {
            self.emit(
                admission(
                    "submission.rejected",
                    json!({"submissionId": self.dispatch.input_id,
                "reason": "execution-failed"}),
                )
                .field("inputId", self.dispatch.input_id.as_str()),
            )?;
        }
        self.state = State::Failed;
        self.deadline = None;
        payload["message"] = json!(error.message);
        self.kill().await?;
        self.emit(Event::new("invocation.failed", payload))?;
        if let Some(id) = self.start_id.take() {
            reply(id, Err(error))?;
        }
        Ok(())
    }

    fn fail_active_turn(&mut self, message: &str, code: Option<&str>) -> io::Result<()> {
        if self.state == State::Active
            && let Some(turn_id) = &self.turn_id
        {
            let mut payload = json!({"turnId": turn_id, "status": "failed", "message": message});
            if let Some(code) = code {
                payload["code"] = json!(code);
            }
            self.emit(
                Event::new("turn.failed", payload)
                    .field("turnId", turn_id.as_str())
                    .field("inputId", self.dispatch.input_id.as_str()),
            )?;
        }
        Ok(())
    }

    async fn on_exit(&mut self) -> io::Result<()> {
        let child = self.child.as_mut().expect("exit observed on child stdout");
        let status = child.exited().await?;
        self.child = None;
        self.exit = Some(status);
        let message = format!("Codex app-server exited: {status}");
        if self.start_id.is_some() {
            return self.fail(Error::new(-32005, message), json!({})).await;
        }
        self.fail_active_turn(&message, None)?;
        self.deadline = None;
        self.state = State::Exited;
        self.emit(Event::new("invocation.exited", exit_fields(status)))
    }

    async fn kill(&mut self) -> io::Result<()> {
        if let Some(child) = &mut self.child {
            self.exit = Some(child.terminate().await?);
            self.child = None;
        }
        Ok(())
    }

    fn diagnostic(&mut self, level: &str, message: &str) -> io::Result<()> {
        self.emit(Event::new(
            "diagnostic",
            json!({"level": level, "source": "harness", "message": message}),
        ))
    }

    fn report_transcript(&mut self) -> io::Result<()> {
        let mut event = Event::new("provider.transcript.reported", json!({
            "kind": "provider-transcript-jsonl", "provider": "codex", "artifactPath": self.transcript.path
        })).field("inputId", self.dispatch.input_id.as_str())
            .field("driver", json!({"kind": DRIVER, "rawType": "provider-transcript.sidecar"}));
        if let Some(turn_id) = &self.turn_id {
            event = event.field("turnId", turn_id.as_str());
        }
        self.emit(event)
    }

    fn emit(&mut self, event: Event) -> io::Result<()> {
        self.seq += 1;
        self.last_activity_at = timestamp();
        let mut params = json!({
            "invocationId": self.dispatch.invocation_id, "seq": self.seq, "time": self.last_activity_at,
            "type": event.kind, "payload": event.payload, "provenance": broker_provenance("harness-broker", VERSION)
        });
        if let Some(correlation) = &self.dispatch.correlation {
            params["correlation"] = correlation.clone();
        }
        params
            .as_object_mut()
            .unwrap()
            .extend(event.extra.as_object().unwrap().clone());
        output(json!({"jsonrpc": "2.0", "method": "invocation.event", "params": params}))
    }

    fn snapshot(&self) -> Value {
        let active = self.state == State::Active;
        let mut process = json!({"brokerPid": std::process::id(), "childPid": self.pid});
        if let Some(exit) = self.exit {
            process
                .as_object_mut()
                .unwrap()
                .extend(exit_fields(exit).as_object().unwrap().clone());
        }
        let mut snapshot = json!({
            "invocationId": self.dispatch.invocation_id,
            "state": self.state.wire(), "driver": DRIVER, "startedAt": self.started_at,
            "lastActivityAt": self.last_activity_at, "turnsCompleted": self.turns_completed,
            "currentSeq": self.seq, "retentionFloorSeq": 0,
            "capabilities": capabilities(), "pendingInputIds": [], "inputDispositions": {},
            "pendingPermissionRequests": [], "brokerQueue": [], "turnManifests": [], "process": process,
            "seat": {"state": match self.state {
                State::Ready => "idle",
                State::Active => "turn-active",
                State::Failed | State::Exited | State::Disposed => "terminal",
                _ => "starting"
            }}
        });
        if let Some(turn_id) = &self.turn_id {
            snapshot["turnManifests"] = json!([{"invocationId": self.dispatch.invocation_id,
                "turnId": turn_id, "policy": "open", "submissionIds": [self.dispatch.input_id]}]);
            if active {
                snapshot["currentTurnId"] = json!(turn_id);
                snapshot["seat"] =
                    json!({"state": "turn-active", "turnId": turn_id, "policy": "open"});
            }
        }
        if let Some(continuation) = &self.continuation {
            snapshot["continuation"] = continuation.clone();
        }
        if let Some(context) = &self.normalizer.context {
            snapshot["context"] = context.clone();
        }
        snapshot
    }
}

fn admission(kind: &'static str, payload: Value) -> Event {
    Event::new(kind, payload).field(
        "provenance",
        broker_provenance("harness-broker-admission", "1"),
    )
}

fn broker_provenance(name: &str, version: &str) -> Value {
    json!({"sourceKind": "broker", "normalizer": {"name": name, "version": version}})
}

fn exit_fields(status: ExitStatus) -> Value {
    // Keep the process signal a string, as required by the broker wire.
    let signal = status.signal().map(|signal| match signal {
        9 => "SIGKILL".into(),
        15 => "SIGTERM".into(),
        2 => "SIGINT".into(),
        other => format!("signal {other}"),
    });
    json!({"exitCode": status.code(), "signal": signal})
}

fn timestamp() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn reply(id: Value, result: protocol::Result<Value>) -> io::Result<()> {
    let response = match result {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err(error) => {
            let mut value = json!({"code": error.code, "message": error.message});
            if let Some(data) = error.data {
                value["data"] = data;
            }
            json!({"jsonrpc": "2.0", "id": id, "error": value})
        }
    };
    output(response)
}

fn output(frame: Value) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &frame)?;
    stdout.write_all(b"\n")?;
    stdout.flush()
}
