mod claude;
mod claude_host;
mod claude_tmux;
mod claude_turn;
mod codex;
mod display_command;
mod events;
mod interrupt;
mod presentation;
mod presented_turn;
mod queue;
mod submission;
mod unix;

use std::{
    collections::{HashMap, VecDeque},
    io::{self, BufRead, Write},
    os::unix::process::ExitStatusExt,
    process::ExitStatus,
    time::Duration,
};

use chrono::{SecondsFormat, Utc};
use harness_broker_experimental::protocol;
use serde_json::{Map, Value, json};
use tokio::{
    signal::unix::{SignalKind, signal},
    sync::mpsc,
    time::{Instant, sleep_until},
};

use codex::{Codex, Transcript};
use events::{Event, Normalizer};
use interrupt::PendingInterrupt;
use protocol::{DRIVER, Dispatch, Error, TurnInput, VERSION};
use queue::HeldSubmission;
use submission::{Admission, PendingSteer, Submission, cancellation};
use unix::{Client, Ledger, Output, STDIO};

#[derive(Clone, Copy, PartialEq)]
enum State {
    Initialize,
    ThreadStart,
    ThreadResume,
    TurnStart,
    Active,
    Ready,
    Stopping,
    Failed,
    Exited,
    Disposed,
}

impl State {
    fn wire(self) -> &'static str {
        match self {
            Self::Initialize | Self::ThreadStart | Self::ThreadResume | Self::TurnStart => {
                "starting"
            }
            Self::Active => "turn_active",
            Self::Ready => "ready",
            Self::Stopping => "stopping",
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
    claude: Option<claude::Claude>,
    pid: Option<u32>,
    presentation: Option<presentation::Presentation>,
    presented_turn: presented_turn::PresentedTurn,
    exit: Option<ExitStatus>,
    transcript: Option<Transcript>,
    normalizer: Normalizer,
    state: State,
    deadline: Option<Deadline>,
    start_id: Option<(Client, Value)>,
    output: Output,
    ledger: Option<Ledger>,
    turn_policy: String,
    turn_manifests: Vec<Value>,
    submissions: HashMap<String, Admission>,
    held_steers: VecDeque<Submission>,
    steering: Option<PendingSteer>,
    next_native_rpc: u64,
    broker_queue: VecDeque<HeldSubmission>,
    interrupts: HashMap<u64, PendingInterrupt>,
    preempt_interrupt_turn: Option<String>,
    continuation: Option<Value>,
    input_id: Option<String>,
    turn_id: Option<String>,
    observed_turn: bool,
    seq: u64,
    started_at: String,
    last_activity_at: String,
    turns_completed: u32,
}

fn sequence(params: &Value, key: &str) -> protocol::Result<u64> {
    params[key].as_u64().ok_or_else(|| {
        Error::invalid(
            &format!("params.{key}"),
            "invalid_type",
            "expected a nonnegative sequence",
        )
    })
}

enum ClientInput {
    Line(Client, String),
    Closed(Client),
}

enum Input {
    Client(Option<ClientInput>),
    Native(io::Result<Option<String>>),
    Stderr(io::Result<Option<String>>),
    Timeout,
    ControlTimeout,
    Presentation(Option<presentation::Notice>),
    Claude(Option<presentation::Notice>),
    ClaudeTick,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args == ["--release-info"] {
        return stdout_frame(
            protocol::release_info()?
                .ok_or_else(|| io::Error::other("No embedded release identity"))?,
        );
    }
    if args == ["drivers", "--json"] {
        let hello = protocol::hello(
            &json!({"clientInfo":{"name":"inventory"},"protocolVersions":[protocol::PROTOCOL]}),
            true,
        )
        .map_err(|error| io::Error::other(error.message))?;
        return stdout_frame(hello["drivers"].clone());
    }
    match args.as_slice() {
        [run, transport, stdio]
            if run == "run" && transport == "--transport" && stdio == "stdio" =>
        {
            serve(None).await
        }
        [run, transport, unix, flags @ ..]
            if run == "run" && transport == "--transport" && unix == "unix" =>
        {
            let options = unix::Options::parse(flags)?;
            tokio::task::LocalSet::new()
                .run_until(serve(Some(options)))
                .await
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Usage: harness-broker-experimental run --transport stdio|unix",
        )),
    }
}

async fn serve(options: Option<unix::Options>) -> io::Result<()> {
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let (tx, mut rx) = mpsc::channel(64);
    let mut broker = Broker {
        options,
        ..Broker::default()
    };
    let listener = if let Some(options) = &broker.options {
        Some(options.bind()?)
    } else {
        broker.output.attach(STDIO)?;
        let tx = tx.clone();
        std::thread::spawn(move || {
            for line in io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                if tx.blocking_send(ClientInput::Line(STDIO, line)).is_err() {
                    break;
                }
            }
            let _ = tx.blocking_send(ClientInput::Closed(STDIO));
        });
        None
    };
    let observer = broker
        .options
        .as_ref()
        .and_then(|options| options.observer.as_deref())
        .map(unix::bind)
        .transpose()?;
    let observer_output = broker.output.clone();
    let observer_tx = tx.clone();
    let observe = async {
        match observer {
            Some((listener, _lease)) => {
                unix::accept(listener, observer_output, observer_tx, true).await
            }
            None => std::future::pending().await,
        }
    };
    let output = broker.output.clone();
    let accept = async {
        match listener {
            Some((listener, _lease)) => unix::accept(listener, output, tx, false).await,
            None => std::future::pending().await,
        }
    };
    let result = tokio::select! {
        biased;
        _ = terminate.recv() => Ok(()),
        _ = interrupt.recv() => Ok(()),
        result = accept => result,
        result = observe => result,
        result = broker.run(&mut rx) => result,
    };
    if let Some(invocation) = &mut broker.invocation {
        if invocation.dispatch.claude && !invocation.state.terminal() {
            invocation.stop(&json!("worker-shutdown")).await?;
        } else {
            invocation.kill().await?;
        }
    }
    result
}

#[derive(Default)]
struct Broker {
    invocation: Option<Invocation>,
    options: Option<unix::Options>,
    output: Output,
    controller_id: Option<String>,
}

impl Broker {
    async fn run(&mut self, input: &mut mpsc::Receiver<ClientInput>) -> io::Result<()> {
        loop {
            let next = match &mut self.invocation {
                Some(invocation) => invocation.next(input).await,
                None => Input::Client(input.recv().await),
            };
            match next {
                Input::Client(None) => return Ok(()),
                Input::Client(Some(ClientInput::Closed(STDIO))) => return Ok(()),
                Input::Client(Some(ClientInput::Closed(client))) => {
                    if self.output.controller() == Some(client) {
                        self.controller_id = None;
                    }
                    self.output.disconnect(client);
                }
                Input::Client(Some(ClientInput::Line(client, line))) => {
                    self.request(client, &line).await?
                }
                event => {
                    let invocation = self.invocation.as_mut().ok_or_else(|| {
                        io::Error::other("Received a native event without an invocation")
                    })?;
                    invocation.receive(event).await?;
                }
            }
            if let Some(invocation) = &mut self.invocation {
                invocation.actuate_submissions().await?;
            }
        }
    }

    async fn request(&mut self, client: Client, line: &str) -> io::Result<()> {
        if line.trim().is_empty() {
            return Ok(());
        }
        let request: Value = match serde_json::from_str(line) {
            Ok(request) => request,
            Err(_) => {
                return self.output.reply(
                    client,
                    Value::Null,
                    Err(Error::new(-32700, "Parse error")),
                );
            }
        };
        let id = request["id"].clone();
        let Some(method) = request["method"]
            .as_str()
            .filter(|_| request["jsonrpc"] == "2.0")
        else {
            return self.output.reply(
                client,
                Value::Null,
                Err(Error::new(-32600, "Invalid Request")),
            );
        };
        if request.get("id").is_none() {
            return Ok(()); // No controller notifications are part of the subset.
        }
        if !(id.is_string() || id.is_number() || id.is_null()) {
            return self.output.reply(
                client,
                Value::Null,
                Err(Error::new(-32600, "Invalid Request")),
            );
        }
        let params = &request["params"];
        let durable = self.options.is_some();
        if self.output.is_observer(client) {
            let result = match method {
                "broker.hello" => protocol::hello(params, durable),
                "broker.health" => Ok(json!({"status":"ok","activeInvocations":
                    usize::from(self.invocation.as_ref().is_some_and(|inv| !inv.state.terminal()))})),
                "broker.listInvocations" => Ok(
                    json!({"invocations":self.invocation.iter().map(Invocation::snapshot).collect::<Vec<_>>()}),
                ),
                "invocation.snapshot" => self.inspect_or_dispose(method, params)?,
                "invocation.eventsSince"
                | "invocation.status"
                | "queue.list"
                | "seat.probe"
                | "turn.manifest" => self.control(method, params).await?,
                _ => Err(Error::new(-32601, "Method not found")),
            };
            if method == "invocation.eventsSince"
                && let Ok(value) = &result
                && let Some(seq) = value["currentSeq"].as_u64()
            {
                // This reply and future notifications share the same ordered writer.
                self.output.subscribe(client, seq);
            }
            return self.output.reply(client, id, result);
        }
        // The cold HRC controller starts on a private, freshly leased socket.
        // Once the invocation exists, replacement control requires attach.
        if durable
            && self.invocation.is_some()
            && !matches!(method, "broker.hello" | "broker.health" | "broker.attach")
            && self.output.controller() != Some(client)
        {
            return self.output.reply(
                client,
                id,
                Err(Error::new(-32015, "Controller must attach")),
            );
        }
        let result = match method {
            "broker.hello" => protocol::hello(params, durable),
            "broker.health" if durable => Ok(json!({"status":"ok","activeInvocations":
                usize::from(self.invocation.as_ref().is_some_and(|inv| !inv.state.terminal()))})),
            "broker.attach" if durable => self.attach(client, params)?,
            "invocation.start" => match Dispatch::parse(params, durable) {
                Ok(dispatch) if self.invocation.is_none() => {
                    let ledger = self
                        .options
                        .as_ref()
                        .map(|options| options.open_ledger(&dispatch.invocation_id))
                        .transpose();
                    let started = match ledger {
                        Ok(ledger) => {
                            Invocation::new(
                                dispatch,
                                (client, id.clone()),
                                self.output.clone(),
                                ledger,
                            )
                            .await
                        }
                        Err(error) => Err(Error::new(
                            -32007,
                            format!("Unable to open event ledger: {error}"),
                        )),
                    };
                    match started {
                        Ok(invocation) => {
                            self.output.attach(client)?;
                            let invocation = self.invocation.insert(invocation);
                            invocation.record_policy()?;
                            if invocation.dispatch.claude {
                                return invocation.announce_claude();
                            }
                            invocation.report_surface()?;
                            let mut initialize =
                                json!({"clientInfo":{"name":"harness-broker","version":VERSION}});
                            if invocation.dispatch.presented {
                                initialize["capabilities"] = json!({"experimentalApi":true});
                            }
                            invocation.send(1, "initialize", initialize).await?;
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
            "submission.withdraw" if durable => match queue::Withdraw::parse(params) {
                Ok(selector) => match &mut self.invocation {
                    Some(invocation) => Ok(invocation.withdraw(selector)?),
                    None => Ok(json!({"outcome":"unknown"})),
                },
                Err(error) => Err(error),
            },
            "invocation.interrupt" if durable => {
                let invocation = match Self::control_invocation(&mut self.invocation, params) {
                    Ok(invocation) => invocation,
                    Err(error) => return self.output.reply(client, id, Err(error)),
                };
                return invocation.interrupt(client, id, params).await;
            }
            "invocation.status"
            | "invocation.eventsSince"
            | "invocation.ackEvents"
            | "invocation.stop"
            | "submission.invoke"
            | "submission.steer"
            | "submission.enqueue"
            | "submission.preempt"
            | "queue.list"
            | "queue.jump"
            | "queue.cancel"
            | "seat.probe"
            | "turn.manifest"
                if durable =>
            {
                self.control(method, params).await?
            }
            _ => Err(Error::new(-32601, "Method not found")),
        };
        self.output.reply(client, id, result)
    }

    fn attach(&mut self, client: Client, params: &Value) -> io::Result<protocol::Result<Value>> {
        let Some(options) = &self.options else {
            return Ok(Err(Error::new(-32601, "Method not found")));
        };
        let invocation = self.invocation.as_ref();
        let denied = || {
            Error::new(
                -32014,
                "Attach rejected: identity, token or invocation mismatch",
            )
        };
        let Some(invocation) = invocation.filter(|invocation| {
            params["invocationId"] == invocation.dispatch.invocation_id
                && options.matches(params)
                && ["startRequestHash", "selectedProfileHash"]
                    .iter()
                    .all(|key| {
                        params[*key].is_string()
                            && invocation
                                .dispatch
                                .correlation
                                .as_ref()
                                .and_then(|corr| corr.get(*key))
                                .is_none_or(|expected| &params[*key] == expected)
                    })
        }) else {
            return Ok(Err(denied()));
        };
        let Some(controller) = params["controllerInstanceId"]
            .as_str()
            .filter(|id| !id.is_empty())
        else {
            return Ok(Err(denied()));
        };
        if params.get("lastProjectedSeq").is_some()
            && params["lastProjectedSeq"]
                .as_u64()
                .is_none_or(|seq| seq > invocation.seq)
        {
            return Ok(Err(Error::new(
                -32013,
                "Attach cursor is outside the committed ledger",
            )));
        }
        self.output.attach(client)?;
        self.controller_id = Some(controller.to_owned());
        Ok(Ok(json!({
            "attached":true, "brokerInstanceId":format!("broker_{}", std::process::id()),
            "runtimeId":options.runtime,"generation":options.generation,
            "invocationId":invocation.dispatch.invocation_id,"activeControllerInstanceId":controller,
            "currentSeq":invocation.seq,"retentionFloorSeq":0,"snapshot":invocation.snapshot()
        })))
    }

    fn control_invocation<'a>(
        invocation: &'a mut Option<Invocation>,
        params: &Value,
    ) -> protocol::Result<&'a mut Invocation> {
        let id = protocol::string(&params["invocationId"], "params.invocationId")?;
        invocation
            .as_mut()
            .filter(|inv| inv.dispatch.invocation_id == id)
            .ok_or_else(|| Error::new(-32001, format!("Unknown invocation: {id}")))
    }

    async fn control(
        &mut self,
        method: &str,
        params: &Value,
    ) -> io::Result<protocol::Result<Value>> {
        let invocation = match Self::control_invocation(&mut self.invocation, params) {
            Ok(invocation) => invocation,
            Err(error) => return Ok(Err(error)),
        };
        match method {
            "invocation.status" => {
                let mut status = invocation.snapshot();
                status["process"]["pid"] = json!(invocation.pid);
                Ok(Ok(status))
            }
            "invocation.eventsSince" => Ok(invocation.replay(params)),
            "invocation.ackEvents" => {
                let Some(controller) = params["controllerInstanceId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                else {
                    return Ok(Err(Error::invalid(
                        "params.controllerInstanceId",
                        "required",
                        "expected controller identity",
                    )));
                };
                if self
                    .controller_id
                    .as_deref()
                    .is_some_and(|current| current != controller)
                {
                    return Ok(Err(Error::new(
                        -32015,
                        "Controller fenced by a newer attach",
                    )));
                }
                let acknowledged = invocation.ack(params);
                if acknowledged.is_ok() && self.controller_id.is_none() {
                    self.controller_id = Some(controller.to_owned());
                }
                Ok(acknowledged)
            }
            "invocation.stop" => Ok(Ok(invocation.stop(&params["reason"]).await?)),
            "submission.invoke" | "submission.steer" | "submission.enqueue"
            | "submission.preempt" => invocation.admit(method, params).await,
            "queue.list" => Ok(Ok(json!({"entries":invocation.queue_entries()}))),
            "queue.jump" | "queue.cancel" => invocation.edit_queue(method, params),
            "seat.probe" => Ok(Ok(json!({"invocationId":invocation.dispatch.invocation_id,
                "seat":invocation.seat(), "brokerHeldDepth":invocation.broker_queue.len()}))),
            "turn.manifest" => Ok(invocation.turn_manifest(params)),
            _ => unreachable!("only supported Unix control methods are routed"),
        }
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
    async fn new(
        dispatch: Dispatch,
        start: (Client, Value),
        output: Output,
        ledger: Option<Ledger>,
    ) -> protocol::Result<Self> {
        let directory = dispatch.artifact_dir.as_deref().or_else(|| {
            ledger
                .as_ref()
                .and_then(|ledger| ledger.directory().to_str())
        });
        let transcript = if dispatch.claude {
            None
        } else {
            Some(Transcript::open(directory).map_err(|err| {
                Error::new(
                    -32007,
                    format!("Unable to open Codex provider transcript: {err}"),
                )
            })?)
        };
        let claude = if dispatch.claude {
            let Some(lease) = dispatch.terminal.as_ref() else {
                return Err(Error::unsupported("Claude requires an HRC terminal lease"));
            };
            let driver_kind = dispatch.driver_kind();
            let host = tokio::time::timeout(
                dispatch.startup_timeout,
                claude_host::Host::start(&dispatch, lease),
            )
            .await
            .map_err(|_| Error::new(-32006, format!("Timed out opening {driver_kind}")))?
            .map_err(|error| {
                Error::new(-32005, format!("Unable to start {driver_kind}: {error}"))
            })?;
            Some(
                claude::Claude::new(host, directory, driver_kind).map_err(|error| {
                    Error::new(-32007, format!("Unable to open Claude evidence: {error}"))
                })?,
            )
        } else {
            None
        };
        let (child, presentation) = if dispatch.claude {
            (None, None)
        } else if dispatch.presented {
            let lease = dispatch.terminal.as_ref().ok_or_else(|| {
                Error::unsupported("Presented Codex requires an HRC terminal lease")
            })?;
            tokio::time::timeout(dispatch.startup_timeout, async {
                let (host, child) = presentation::Presentation::start(&dispatch, lease).await?;
                let socket = presentation::websocket(&host.socket).await?;
                Ok::<_, io::Error>((Codex::websocket(socket, child), Some(host)))
            })
            .await
            .map_err(|_| Error::new(-32006, "Timed out opening presented Codex transport"))?
            .map_err(|error| {
                Error::new(
                    -32005,
                    format!("Unable to open presented Codex transport: {error}"),
                )
            })
            .map(|(child, host)| (Some(child), host))?
        } else {
            (Some(Codex::spawn(&dispatch)?), None)
        };
        let pid = claude
            .as_ref()
            .and_then(|driver| driver.host.pid)
            .or_else(|| child.as_ref().and_then(Codex::pid))
            .or_else(|| {
                presentation
                    .as_ref()
                    .and_then(presentation::Presentation::provider_pid)
            });
        let now = timestamp();
        let limit = dispatch.startup_timeout;
        Ok(Self {
            dispatch,
            child,
            claude,
            pid,
            exit: None,
            presentation,
            presented_turn: presented_turn::PresentedTurn::default(),
            transcript,
            normalizer: Normalizer::default(),
            state: State::Initialize,
            deadline: Some(Deadline {
                started: Instant::now(),
                limit,
            }),
            start_id: Some(start),
            output,
            ledger,
            turn_policy: "open".into(),
            turn_manifests: Vec::new(),
            submissions: HashMap::new(),
            held_steers: VecDeque::new(),
            steering: None,
            next_native_rpc: 4,
            broker_queue: VecDeque::new(),
            interrupts: HashMap::new(),
            preempt_interrupt_turn: None,
            continuation: None,
            input_id: None,
            turn_id: None,
            observed_turn: false,
            seq: 0,
            started_at: now.clone(),
            last_activity_at: now,
            turns_completed: 0,
        })
    }

    fn record_policy(&mut self) -> io::Result<()> {
        if let Some(policy) = &self.dispatch.policy {
            self.emit(Event::new("lifecycle.policy.accepted", json!({
                "policyId":policy["policyId"], "policyHash":policy["policyHash"],
                "retentionMode":"keep-alive", "harnessRecoveryMode":"none", "turnRetryMode":"none"
            })))?;
        }
        Ok(())
    }

    fn replay(&self, params: &Value) -> protocol::Result<Value> {
        let after = sequence(params, "afterSeq")?;
        let types = params
            .get("types")
            .map(|types| {
                types
                    .as_array()
                    .filter(|values| values.iter().all(Value::is_string))
                    .ok_or_else(|| {
                        Error::invalid(
                            "params.types",
                            "invalid_type",
                            "expected an array of event types",
                        )
                    })
            })
            .transpose()?;
        let ledger = self
            .ledger
            .as_ref()
            .ok_or_else(|| Error::new(-32002, "Invocation has no event ledger"))?;
        let events: Vec<_> = ledger
            .events
            .iter()
            .skip(after.try_into().unwrap_or(usize::MAX))
            .filter(|event| types.is_none_or(|types| types.contains(&event["type"])))
            .collect();
        Ok(json!({"events":events,"currentSeq":self.seq,"retentionFloorSeq":0}))
    }

    fn ack(&mut self, params: &Value) -> protocol::Result<Value> {
        let through = sequence(params, "throughSeq")?;
        let ledger = self
            .ledger
            .as_mut()
            .ok_or_else(|| Error::new(-32002, "Invocation has no event ledger"))?;
        if through < ledger.acked() || through > self.seq {
            return Err(Error::new(
                -32013,
                "ACK cursor is outside the committed, unacknowledged range",
            ));
        }
        ledger
            .ack(through)
            .map_err(|error| Error::new(-32007, format!("Unable to commit ACK: {error}")))?;
        Ok(json!({"ackedThroughSeq":through}))
    }

    async fn stop(&mut self, reason: &Value) -> io::Result<Value> {
        if self.state.terminal() {
            return Ok(json!({"accepted":false,"state":self.state.wire()}));
        }
        if self.dispatch.driver_kind() == protocol::CLAUDE_TMUX {
            self.drain_claude()?;
        }
        let previous = self.state;
        self.state = State::Stopping;
        let payload = reason
            .as_str()
            .map_or_else(|| json!({}), |reason| json!({"reason":reason}));
        self.emit(Event::new("invocation.stopping", payload))?;
        self.deadline = None;
        if let Some(mut host) = self.presentation.take() {
            host.stop().await;
        }
        if let Some(mut child) = self.child.take() {
            self.exit = child.stop(self.dispatch.stop_grace).await?;
        }
        let mut exit = Value::Object(self.exit.map(exit_fields).unwrap_or_default());
        if self.dispatch.claude {
            self.cancel_claude_pending()?;
            if let Some(mut driver) = self.claude.take() {
                let status = driver.host.stop(self.dispatch.stop_grace).await?;
                exit = claude_turn::exit_payload(&status);
            }
        } else if self.dispatch.presented {
            if let Some(id) = self.pending_presented_input() {
                self.emit(cancellation(&id, true))?;
            }
        } else if previous == State::TurnStart {
            self.emit(cancellation(self.input_id()?, true))?;
        }
        if !self.dispatch.presented
            && previous == State::Active
            && let Some(turn_id) = &self.turn_id
        {
            self.emit(
                Event::new(
                    "turn.interrupted",
                    json!({"turnId":turn_id, "status":"interrupted"}),
                )
                .field("turnId", turn_id.as_str())
                .optional_field("inputId", self.input_id.as_deref()),
            )?;
        }
        self.cancel_held_submissions()?;
        self.close_interrupts()?;
        self.state = State::Exited;
        self.emit(Event::new("invocation.exited", exit))?;
        if let Some((client, id)) = self.start_id.take() {
            self.output.reply(
                client,
                id,
                Err(Error::new(-32002, "Invocation stopped during start")),
            )?;
        }
        Ok(json!({"accepted":true,"state":self.state.wire()}))
    }

    async fn next(&mut self, input: &mut mpsc::Receiver<ClientInput>) -> Input {
        let control_deadline = self
            .broker_queue
            .iter()
            .filter_map(|entry| entry.expires_at)
            .chain(self.interrupts.values().map(|pending| pending.expires_at))
            .min();
        let timeout = async {
            match &self.deadline {
                Some(deadline) => sleep_until(deadline.started + deadline.limit).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            line = input.recv() => Input::Client(line),
            event = async {
                match &mut self.child {
                    Some(child) => child.next().await,
                    None => std::future::pending().await,
                }
            } => event,
            notice = async {
                match &mut self.claude {
                    Some(driver) => driver.host.notices.recv().await,
                    None => std::future::pending().await,
                }
            } => Input::Claude(notice),
            _ = tokio::time::sleep(Duration::from_millis(100)), if self.claude.is_some() => Input::ClaudeTick,
            notice = async {
                match &mut self.presentation {
                    Some(host) => host.notices.recv().await,
                    None => std::future::pending().await,
                }
            }, if self.presentation.as_ref().is_some_and(|host| !host.notices.is_closed() || !host.notices.is_empty()) => Input::Presentation(notice),
            _ = timeout => Input::Timeout,
            _ = async {
                match control_deadline {
                    Some(at) => sleep_until(at).await,
                    None => std::future::pending().await,
                }
            } => Input::ControlTimeout,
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
            Input::Stderr(_) => Ok(()),
            Input::Presentation(notice) => self.presentation_notice(notice).await,
            Input::Claude(notice) => self.receive_claude(notice).await,
            Input::ClaudeTick => self.tick_claude().await,
            Input::Timeout => self.timed_out().await,
            Input::ControlTimeout => self.expire_controls(),
            Input::Client(_) => unreachable!("client input handled by the broker"),
        }
    }

    async fn send(&mut self, id: u32, method: &str, params: Value) -> io::Result<()> {
        self.write_native(json!({"id": id, "method": method, "params": params}))
            .await
    }

    async fn write_native(&mut self, frame: Value) -> io::Result<()> {
        if let Err(error) = self.send_native(frame).await {
            self.fail(Error::new(-32005, error.to_string()), json!({}))
                .await?;
        }
        Ok(())
    }

    async fn send_native(&mut self, frame: Value) -> io::Result<()> {
        match &mut self.child {
            Some(child) => child.send(frame).await,
            None => Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "Codex child is absent",
            )),
        }
    }

    fn next_rpc(&mut self) -> u64 {
        let id = self.next_native_rpc;
        self.next_native_rpc += 1;
        id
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
                .as_mut()
                .ok_or_else(missing_codex_transcript)
                .and_then(|transcript| transcript.commit(line, method, events::native_id(params)))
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

        if self
            .steering
            .as_ref()
            .is_some_and(|steer| frame["id"] == steer.rpc)
        {
            return self.steer_reply(&frame);
        }
        if self.dispatch.presented && self.presented_rpc(&frame).await? {
            return Ok(());
        }
        if let Some(pending) = frame["id"]
            .as_u64()
            .and_then(|id| self.interrupts.remove(&id))
        {
            let reason = match frame.get("error") {
                Some(error) => Some(
                    error["message"]
                        .as_str()
                        .unwrap_or("Codex turn/interrupt failed"),
                ),
                None if frame.get("result").is_none() => {
                    Some("Codex turn/interrupt returned no result")
                }
                None => None,
            };
            return self.finish_interrupt(pending, reason);
        }
        let expected_id = match self.state {
            State::Initialize => 1,
            State::ThreadStart => 2,
            State::ThreadResume => 0,
            State::TurnStart => 3,
            _ => return Ok(()),
        };
        if frame["id"] != expected_id {
            return Ok(());
        }
        if let Some(error) = frame.get("error") {
            return self.native_error(error).await;
        }
        let result = &frame["result"];
        match self.state {
            State::Initialize => self.initialized(result).await,
            State::ThreadStart | State::ThreadResume => self.thread_started(result).await,
            State::TurnStart => self.delivered(result).await,
            _ => unreachable!("matched a pending native request"),
        }
    }

    async fn native_error(&mut self, error: &Value) -> io::Result<()> {
        let message = error["message"]
            .as_str()
            .unwrap_or("Codex app-server RPC failed");
        if self.state == State::ThreadResume
            && let Some(thread_id) = self.dispatch.resume_thread_id.as_deref()
            && codex::is_missing_thread(error, message)
            && self.dispatch.driver["resumeFallback"] != "fail"
        {
            self.emit(Event::new("driver.notice", json!({
                "message": format!("Codex thread {thread_id} was not found; starting a fresh thread"),
                "code": "resume_fallback_start_fresh",
                "data": {"missingThreadId": thread_id}
            })))?;
            return self.start_thread().await;
        }
        let mut payload = json!({});
        if let Some(code) = codex::error_code(error) {
            payload["code"] = json!(code);
        }
        self.fail(Error::new(-32005, message), payload).await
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
        if self.dispatch.presented {
            return self.start_hook_trust().await;
        }
        self.start_or_resume().await
    }

    async fn start_or_resume(&mut self) -> io::Result<()> {
        if let Some(thread_id) = self.dispatch.resume_thread_id.as_deref() {
            let params = codex::thread_resume(&self.dispatch, thread_id);
            self.state = State::ThreadResume;
            self.arm(self.dispatch.startup_timeout);
            return self.send(0, "thread/resume", params).await;
        }
        self.start_thread().await
    }

    async fn start_thread(&mut self) -> io::Result<()> {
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
        if let Some(host) = &self.presentation
            && let Err(error) = host.publish_thread(thread_id, result["thread"]["path"].as_str())
        {
            return self
                .fail(
                    Error::new(
                        -32007,
                        format!("Could not publish TUI attach token: {error}"),
                    ),
                    json!({}),
                )
                .await;
        }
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
        let mut started = json!({
            "command":self.dispatch.command,"args":self.dispatch.args,"cwd":self.dispatch.cwd
        });
        if let Some(pid) = self.pid {
            started["pid"] = json!(pid);
        }
        self.emit(Event::new("invocation.started", started))?;
        let continuation = json!({"provider": "codex", "kind": "thread", "key": thread_id});
        self.continuation = Some(continuation.clone());
        self.emit(
            Event::new("continuation.updated", continuation)
                .field("provenance", broker_provenance(DRIVER, VERSION)),
        )?;
        self.emit(Event::new("invocation.ready", json!({"state": "ready"})))?;
        self.state = State::Ready;
        self.deadline = None;

        let Some(input) = self.dispatch.initial_input.take() else {
            return self.reply_started();
        };
        self.register_initial_submission(&input.id)?;
        self.start_turn(input).await
    }

    fn input_id(&self) -> io::Result<&str> {
        self.input_id
            .as_deref()
            .ok_or_else(|| io::Error::other("Codex turn is missing its input ID"))
    }

    async fn start_turn(&mut self, input: TurnInput) -> io::Result<()> {
        if self.dispatch.claude {
            return self.queue_claude_turn(input);
        }
        if self.dispatch.presented {
            return self.start_presented_turn(input).await;
        }
        let id = input.id;
        self.turn_id = None;
        self.observed_turn = false;
        self.normalizer.begin_turn();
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
                json!({"content": input.text, "inputId": id, "role": "user"}),
            )
            .field("inputId", id.as_str())
            .field("driver", json!({"kind": DRIVER, "rawType": "broker.input"})),
        )?;
        self.state = State::TurnStart;
        self.input_id = Some(id);
        self.arm(self.dispatch.turn_timeout);
        let Some(thread) = self
            .continuation
            .as_ref()
            .and_then(|value| value["key"].as_str())
        else {
            return self
                .fail(
                    Error::new(-32005, "Codex thread is absent at turn start"),
                    json!({}),
                )
                .await;
        };
        let params = codex::turn_start(
            &self.dispatch,
            thread,
            &input.text,
            &input.images,
            input.output_schema.as_ref(),
        );
        self.send(3, "turn/start", params).await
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
        let input_id = self.input_id()?.to_owned();
        self.turn_manifests
            .push(json!({"invocationId":self.dispatch.invocation_id,
            "turnId":turn_id,"policy":self.turn_policy,"submissionIds":[input_id]}));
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
        self.reply_started()
    }

    fn reply_started(&mut self) -> io::Result<()> {
        if let Some((client, id)) = self.start_id.take() {
            self.output.reply(
                client,
                id,
                Ok(json!({"invocationId": self.dispatch.invocation_id,
                "state": self.state.wire(), "capabilities": self.capabilities()})),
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
        if self.dispatch.presented {
            return self
                .presented_notification(method, params, provenance)
                .await;
        }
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

        self.observe_steer(method, params, &provenance)?;
        for mut event in self.normalizer.notifications(method, params, &provenance) {
            let terminal = event.kind.starts_with("turn.");
            if terminal {
                event = event.field("inputId", self.input_id()?);
            }
            if event.kind == "turn.completed" {
                self.turns_completed += 1;
            }
            self.emit(event)?;
            if terminal {
                self.state = State::Ready;
                self.deadline = None;
                self.fallback_steer();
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
            let Some(turn_id) = self.turn_id.as_deref() else {
                return self.fail(Error::new(-32005, message), fields).await;
            };
            fields["turnId"] = json!(turn_id);
            fields["status"] = json!("failed");
            self.emit(
                Event::new("turn.failed", fields)
                    .field("turnId", turn_id)
                    .field("inputId", self.input_id()?)
                    .field("driver", json!({"kind": DRIVER, "rawType": "error"}))
                    .field("provenance", provenance),
            )?;
            self.state = State::Ready;
            self.deadline = None;
            self.fallback_steer();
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
        let Some(deadline) = self.deadline.take() else {
            return Ok(());
        };
        match self.state {
            State::Initialize | State::ThreadStart | State::ThreadResume => {
                let stage = match self.state {
                    State::Initialize if self.dispatch.claude => "claude-session-start",
                    State::Initialize => self.presented_startup_stage().unwrap_or("initialize"),
                    State::ThreadResume => "thread-resume",
                    _ => "thread-start",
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
        if self.dispatch.claude {
            self.cancel_claude_pending()?;
        } else if self.dispatch.presented {
            if let Some(id) = self.pending_presented_input() {
                self.submission_event("submission.lost", &id, json!({"reason":"teardown"}))?;
            }
        } else if self.state == State::TurnStart {
            let input_id = self.input_id()?;
            self.emit(
                admission(
                    "submission.rejected",
                    json!({"submissionId": input_id,
                "reason": "execution-failed"}),
                )
                .field("inputId", input_id),
            )?;
        }
        if !self.dispatch.presented {
            self.cancel_held_submissions()?;
            self.close_interrupts()?;
        }
        self.state = State::Failed;
        self.deadline = None;
        payload["message"] = json!(error.message);
        self.kill().await?;
        self.emit(Event::new("invocation.failed", payload))?;
        if self.dispatch.presented {
            self.cancel_held_submissions()?;
            self.close_interrupts()?;
        }
        if let Some((client, id)) = self.start_id.take() {
            self.output.reply(client, id, Err(error))?;
        }
        Ok(())
    }

    fn fail_active_turn(&mut self, message: &str, code: Option<&str>) -> io::Result<()> {
        if !self.dispatch.presented
            && self.state == State::Active
            && let Some(turn_id) = &self.turn_id
        {
            let mut payload = json!({"turnId": turn_id, "status": "failed", "message": message});
            if let Some(code) = code {
                payload["code"] = json!(code);
            }
            self.emit(
                Event::new("turn.failed", payload)
                    .field("turnId", turn_id.as_str())
                    .optional_field("inputId", self.input_id.as_deref()),
            )?;
        }
        Ok(())
    }

    async fn on_exit(&mut self) -> io::Result<()> {
        let Some(child) = &mut self.child else {
            return Ok(());
        };
        let status = child.stop(Duration::from_millis(75)).await?;
        self.child = None;
        self.exit = status;
        if let Some(mut host) = self.presentation.take() {
            host.stop().await;
        }
        let message = format!("Codex app-server transport closed ({status:?})");
        if self.start_id.is_some() {
            return self.fail(Error::new(-32005, message), json!({})).await;
        }
        self.fail_active_turn(&message, None)?;
        if self.dispatch.presented {
            if let Some(id) = self.pending_presented_input() {
                self.submission_event("submission.lost", &id, json!({"reason":"teardown"}))?;
            }
        } else if self.state == State::TurnStart {
            self.emit(cancellation(self.input_id()?, true))?;
        }
        self.deadline = None;
        self.cancel_held_submissions()?;
        self.close_interrupts()?;
        self.state = State::Exited;
        self.emit(Event::new(
            "invocation.exited",
            Value::Object(status.map(exit_fields).unwrap_or_default()),
        ))
    }

    async fn kill(&mut self) -> io::Result<()> {
        if let Some(mut driver) = self.claude.take() {
            driver.host.stop(self.dispatch.stop_grace).await?;
        }
        if let Some(mut host) = self.presentation.take() {
            host.stop().await;
        }
        if let Some(child) = &mut self.child {
            self.exit = child.terminate().await?;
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
        let transcript = self
            .transcript
            .as_ref()
            .ok_or_else(missing_codex_transcript)?;
        let mut event = Event::new("provider.transcript.reported", json!({
            "kind": "provider-transcript-jsonl", "provider": "codex", "artifactPath": transcript.path
        }))
            .field("driver", json!({"kind": DRIVER, "rawType": "provider-transcript.sidecar"}));
        if let Some(input) = &self.input_id {
            event = event.field("inputId", input.as_str());
        }
        if let Some(turn_id) = &self.turn_id {
            event = event.field("turnId", turn_id.as_str());
        }
        self.emit(event)
    }

    fn emit(&mut self, event: Event) -> io::Result<()> {
        let seq = self.seq + 1;
        let time = timestamp();
        let mut params = Map::from_iter([
            ("invocationId".into(), json!(self.dispatch.invocation_id)),
            ("seq".into(), json!(seq)),
            ("time".into(), json!(time)),
            ("type".into(), json!(event.kind)),
            ("payload".into(), event.payload),
            (
                "provenance".into(),
                broker_provenance("harness-broker", VERSION),
            ),
        ]);
        if let Some(correlation) = &self.dispatch.correlation {
            params.insert("correlation".into(), correlation.clone());
        }
        params.extend(event.extra);
        let params = Value::Object(params);
        if let Some(ledger) = &mut self.ledger {
            ledger.commit(&params)?;
        }
        self.seq = seq;
        self.last_activity_at = time;
        self.output.event(params)
    }

    fn seat(&self) -> Value {
        match self.state {
            State::Ready => json!({"state":"idle"}),
            State::Active => {
                json!({"state":"turn-active","turnId":self.turn_id,"policy":self.turn_policy})
            }
            State::Stopping => json!({"state":"stopping"}),
            state if state.terminal() => json!({"state":"terminal"}),
            _ => json!({"state":"starting"}),
        }
    }

    fn turn_manifest(&self, params: &Value) -> protocol::Result<Value> {
        let turn = protocol::string(&params["turnId"], "params.turnId")?;
        self.turn_manifests
            .iter()
            .find(|manifest| manifest["turnId"] == turn)
            .cloned()
            .ok_or_else(|| Error {
                code: -32002,
                message: format!("Turn not attributed: {turn}"),
                data: Some(json!({"invocationId":self.dispatch.invocation_id,"turnId":turn})),
            })
    }

    fn capabilities(&self) -> Value {
        if self.dispatch.claude {
            let mut caps = protocol::claude_capabilities();
            caps["input"]["busyPolicies"] = json!(["reject", "queue", "steer"]);
            caps
        } else {
            protocol::invocation_capabilities(self.ledger.is_some(), self.dispatch.presented)
        }
    }

    fn snapshot(&self) -> Value {
        let active = self.state == State::Active;
        let mut process = Map::from_iter([
            ("brokerPid".into(), json!(std::process::id())),
            ("childPid".into(), json!(self.pid)),
        ]);
        if let Some(exit) = self.exit {
            process.extend(exit_fields(exit));
        }
        let mut snapshot = json!({
            "invocationId": self.dispatch.invocation_id,
            "state": self.state.wire(), "driver": self.dispatch.driver_kind(), "startedAt": self.started_at,
            "lastActivityAt": self.last_activity_at, "turnsCompleted": self.turns_completed,
            "currentSeq": self.seq, "retentionFloorSeq": 0,
            "capabilities": self.capabilities(), "pendingInputIds": [], "inputDispositions": {},
            "pendingPermissionRequests": [], "brokerQueue": self.queue_entries(),
            "turnManifests": self.turn_manifests, "process": process, "seat": self.seat()
        });
        if let Some(driver) = &self.claude {
            snapshot["pendingPermissionRequests"] =
                json!(driver.permissions.values().collect::<Vec<_>>());
        }
        if active {
            snapshot["currentTurnId"] = json!(self.turn_id);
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

fn missing_codex_transcript() -> io::Error {
    io::Error::other("Codex transcript is absent")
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

fn exit_fields(status: ExitStatus) -> Map<String, Value> {
    // Keep the process signal a string, as required by the broker wire.
    let signal = status.signal().map(|signal| match signal {
        9 => "SIGKILL".into(),
        15 => "SIGTERM".into(),
        2 => "SIGINT".into(),
        other => format!("signal {other}"),
    });
    Map::from_iter([
        ("exitCode".into(), json!(status.code())),
        ("signal".into(), json!(signal)),
    ])
}

fn timestamp() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn reply_frame(id: Value, result: protocol::Result<Value>) -> Value {
    match result {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err(error) => {
            let mut value = json!({"code": error.code, "message": error.message});
            if let Some(data) = error.data {
                value["data"] = data;
            }
            json!({"jsonrpc": "2.0", "id": id, "error": value})
        }
    }
}

fn stdout_frame(frame: Value) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &frame)?;
    stdout.write_all(b"\n")?;
    stdout.flush()
}
