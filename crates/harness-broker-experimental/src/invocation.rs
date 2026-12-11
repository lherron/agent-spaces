mod claude_turn;
mod codex_runtime;
mod interrupt;
mod presented_turn;
mod projection;
pub(crate) mod queue;
mod submission;

use std::{
    collections::{HashMap, VecDeque},
    io,
    process::ExitStatus,
    time::Duration,
};

use serde_json::{Value, json};
use tokio::{
    sync::mpsc,
    time::{Instant, sleep_until},
};

use crate::{
    claude, claude_host,
    codex::{Codex, Transcript},
    events::{Event, Normalizer},
    presentation,
    protocol::{self, Dispatch, Error, VERSION},
    unix::{Client, ClientInput, Ledger, Output},
};

use interrupt::PendingInterrupt;
use projection::{admission, exit_fields, timestamp};
use queue::HeldSubmission;
use submission::{Admission, PendingSteer, Submission, cancellation};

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

pub(super) struct Invocation {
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

pub(super) enum Input {
    Client(Option<ClientInput>),
    Native(io::Result<Option<String>>),
    Stderr(io::Result<Option<String>>),
    Timeout,
    ControlTimeout,
    Presentation(Option<presentation::Notice>),
    Claude(Option<presentation::Notice>),
    ClaudeTick,
}

impl Invocation {
    pub(super) async fn new(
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

    pub(super) async fn begin(&mut self) -> io::Result<()> {
        self.record_policy()?;
        if self.dispatch.claude {
            return self.announce_claude();
        }
        self.report_surface()?;
        let mut initialize = json!({"clientInfo":{"name":"harness-broker","version":VERSION}});
        if self.dispatch.presented {
            initialize["capabilities"] = json!({"experimentalApi":true});
        }
        self.send(1, "initialize", initialize).await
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
    pub(super) fn id(&self) -> &str {
        &self.dispatch.invocation_id
    }

    pub(super) fn correlation(&self) -> Option<&Value> {
        self.dispatch.correlation.as_ref()
    }

    pub(super) fn is_terminal(&self) -> bool {
        self.state.terminal()
    }

    pub(super) async fn shutdown(&mut self) -> io::Result<()> {
        if self.dispatch.claude && !self.state.terminal() {
            self.stop(&json!("worker-shutdown")).await?;
        } else {
            self.kill().await?;
        }
        Ok(())
    }

    pub(super) fn dispose(&mut self) -> io::Result<protocol::Result<Value>> {
        if !self.state.terminal() {
            let state = self.state.wire();
            return Ok(Err(Error {
                code: -32002,
                message: format!("Cannot dispose invocation in state: {state}"),
                data: Some(json!({"invocationId": self.id(), "state": state})),
            }));
        }
        if self.state != State::Disposed {
            self.state = State::Disposed;
            self.emit(Event::new("invocation.disposed", json!({"disposed": true})))?;
        }
        Ok(Ok(json!({"disposed": true})))
    }

    async fn start_turn(&mut self, input: protocol::TurnInput) -> io::Result<()> {
        if self.dispatch.claude {
            self.queue_claude_turn(input)
        } else if self.dispatch.presented {
            self.start_presented_turn(input).await
        } else {
            self.start_codex_turn(input).await
        }
    }

    pub(super) async fn stop(&mut self, reason: &Value) -> io::Result<Value> {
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

    pub(super) async fn next(&mut self, input: &mut mpsc::Receiver<ClientInput>) -> Input {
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

    pub(super) async fn receive(&mut self, input: Input) -> io::Result<()> {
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
            Input::Stderr(_) => Ok(()),
            Input::Presentation(notice) => self.presentation_notice(notice).await,
            Input::Claude(notice) => self.receive_claude(notice).await,
            Input::ClaudeTick => self.tick_claude().await,
            Input::Timeout => self.timed_out().await,
            Input::ControlTimeout => self.expire_controls(),
            Input::Client(_) => unreachable!("client input handled by the broker"),
        }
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
}
