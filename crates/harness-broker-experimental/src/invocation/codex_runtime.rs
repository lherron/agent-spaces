use std::io;

use serde_json::{Value, json};

use crate::{
    codex,
    events::{self, Event},
    protocol::{DRIVER, Error, TurnInput, VERSION},
};

use super::{
    Invocation, State,
    projection::{admission, broker_provenance},
};

impl Invocation {
    pub(super) async fn send(&mut self, id: u32, method: &str, params: Value) -> io::Result<()> {
        self.write_native(json!({"id": id, "method": method, "params": params}))
            .await
    }

    pub(super) async fn write_native(&mut self, frame: Value) -> io::Result<()> {
        if let Err(error) = self.send_native(frame).await {
            self.fail(Error::new(-32005, error.to_string()), json!({}))
                .await?;
        }
        Ok(())
    }

    pub(super) async fn send_native(&mut self, frame: Value) -> io::Result<()> {
        match &mut self.child {
            Some(child) => child.send(frame).await,
            None => Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "Codex child is absent",
            )),
        }
    }

    pub(super) fn next_rpc(&mut self) -> u64 {
        let id = self.next_native_rpc;
        self.next_native_rpc += 1;
        id
    }

    pub(super) async fn native(&mut self, line: &str) -> io::Result<()> {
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

    pub(super) async fn start_or_resume(&mut self) -> io::Result<()> {
        if let Some(thread_id) = self.dispatch.resume_thread_id.as_deref() {
            let params = codex::thread_resume(&self.dispatch, thread_id);
            self.state = State::ThreadResume;
            self.arm(self.dispatch.startup_timeout);
            return self.send(0, "thread/resume", params).await;
        }
        self.start_thread().await
    }

    pub(super) async fn start_thread(&mut self) -> io::Result<()> {
        self.state = State::ThreadStart;
        self.arm(self.dispatch.startup_timeout);
        self.send(2, "thread/start", codex::thread_start(&self.dispatch))
            .await
    }

    pub(super) async fn thread_started(&mut self, result: &Value) -> io::Result<()> {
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

    pub(super) fn input_id(&self) -> io::Result<&str> {
        self.input_id
            .as_deref()
            .ok_or_else(|| io::Error::other("Codex turn is missing its input ID"))
    }

    pub(super) async fn start_codex_turn(&mut self, input: TurnInput) -> io::Result<()> {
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

    pub(super) fn report_transcript(&mut self) -> io::Result<()> {
        let transcript = self
            .transcript
            .as_ref()
            .ok_or_else(missing_codex_transcript)?;
        let event = Event::new("provider.transcript.reported", json!({
            "kind": "provider-transcript-jsonl", "provider": "codex", "artifactPath": transcript.path
        }))
            .field("driver", json!({"kind": DRIVER, "rawType": "provider-transcript.sidecar"}));
        self.emit(
            event
                .optional_field("inputId", self.input_id.as_deref())
                .optional_field("turnId", self.turn_id.as_deref()),
        )
    }
}

pub(super) fn missing_codex_transcript() -> io::Error {
    io::Error::other("Codex transcript is absent")
}
