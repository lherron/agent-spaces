use std::{io, time::Duration};

use serde_json::{Value, json};
use tokio::time::{Instant, sleep};

use crate::{
    claude::{self, Assistant, Pending, Structured},
    claude_host::Delivery,
    events::{Event, tool_started},
    presentation::Notice,
    protocol::{CLAUDE_TMUX, Error, TurnInput},
};

use super::{Invocation, State, projection::admission, submission::cancellation};

pub(super) fn missing_driver() -> io::Error {
    io::Error::other("Claude driver is absent")
}

impl Invocation {
    pub(super) fn announce_claude(&mut self) -> io::Result<()> {
        let claude = self.claude.as_ref().ok_or_else(missing_driver)?;
        let kind = self.dispatch.driver_kind();
        let raw_type = if kind == CLAUDE_TMUX {
            "tmux.surface"
        } else {
            "hrcpty.surface"
        };
        self.emit(
            Event::new("terminal.surface.reported", claude.host.surface.clone())
                .field("driver", json!({"kind":kind,"rawType":raw_type})),
        )?;
        self.emit(Event::new(
            "invocation.started",
            json!({
                "command":self.dispatch.command,"args":self.dispatch.args,"cwd":self.dispatch.cwd,
                "pid":self.pid
            }),
        ))?;
        Ok(())
    }

    pub(super) fn queue_claude_turn(&mut self, input: TurnInput) -> io::Result<()> {
        let (prompt, structured) = if let Some(schema) = input.output_schema {
            let gate = match Structured::new(&schema) {
                Ok(gate) => gate,
                Err(reason) => {
                    self.emit(
                        admission(
                            "input.rejected",
                            json!({
                                "inputId":input.id,"reason":reason,"deliveryEvidence":"not_written"
                            }),
                        )
                        .field("inputId", input.id.as_str()),
                    )?;
                    return self.submission_event(
                        "submission.rejected",
                        &input.id,
                        json!({"reason":reason}),
                    );
                }
            };
            let prompt = format!(
                "{}\n\nreturn ONLY JSON matching this schema, no prose/markdown.\nSchema:\n{schema}",
                input.text
            );
            (prompt, Some(gate))
        } else {
            (input.text.clone(), None)
        };
        self.claude.as_mut().ok_or_else(missing_driver)?.pending = Some(Pending {
            id: input.id,
            body: input.text,
            prompt,
            own: true,
            written: false,
            structured,
        });
        self.state = State::TurnStart;
        self.arm(self.dispatch.turn_timeout);
        Ok(())
    }

    pub(super) async fn tick_claude(&mut self) -> io::Result<()> {
        self.drain_claude()?;
        let claude = self.claude.as_mut().ok_or_else(missing_driver)?;
        if claude.blocked() {
            return Ok(());
        }
        if let Some(pending) = &mut claude.pending
            && !pending.written
        {
            if self.state == State::Ready {
                pending.own = true;
            }
            if self.state == State::Active && (pending.own || self.turn_policy != "open") {
                return Ok(());
            }
            match claude.host.deliver(&pending.prompt, !pending.own).await {
                Delivery::Held => {}
                Delivery::Written => pending.written = true,
                Delivery::Uncertain(error) => {
                    pending.written = true;
                    self.diagnostic(
                        "warn",
                        &format!("Claude input may have been written: {error}"),
                    )?;
                }
            }
        }
        Ok(())
    }

    pub(super) async fn receive_claude(&mut self, notice: Option<Notice>) -> io::Result<()> {
        match notice {
            Some(Notice::Hook(envelope, reply)) => {
                let result = self.claude_hook(&envelope).await;
                let response = match &result {
                    Ok(decision) => Ok(decision.clone()),
                    Err(error) => Err(io::Error::other(error.to_string())),
                };
                let _ = reply.send(response);
                if let Err(error) = result {
                    self.fail(Error::new(-32005, error.to_string()), json!({}))
                        .await?;
                }
            }
            Some(Notice::Control(frame)) => {
                self.drain_claude()?;
                let message = format!("Claude terminal ended: {}", frame["method"]);
                if self.start_id.is_some() {
                    self.fail(
                        Error::new(-32005, message),
                        json!({"code":"ClaudeStartupFailed"}),
                    )
                    .await?;
                } else {
                    self.fail_active_turn(&message, None)?;
                    self.cancel_claude_pending()?;
                    self.cancel_held_submissions()?;
                    self.close_interrupts()?;
                    self.claude.take();
                    self.deadline = None;
                    self.state = State::Exited;
                    self.emit(Event::new(
                        "invocation.exited",
                        exit_payload(&frame["params"]),
                    ))?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    async fn claude_hook(&mut self, envelope: &Value) -> io::Result<Option<Value>> {
        let hook = &envelope["hookData"];
        let raw = envelope["hookEventName"]
            .as_str()
            .or_else(|| hook["hook_event_name"].as_str())
            .unwrap_or("unknown");
        let session = hook["session_id"].as_str().filter(|id| !id.is_empty());
        if let (Some(session), Some(continuation)) = (session, &self.continuation)
            && continuation["key"] != session
            && raw != "SessionStart"
        {
            return Ok(None);
        }
        if raw == "SessionStart" {
            if let Some(expected) = &self.dispatch.resume_session
                && session != Some(expected)
            {
                return Err(io::Error::other(
                    "Claude did not resume the requested Anthropic session",
                ));
            }
            if let Some(path) = hook["transcript_path"].as_str() {
                let resume = self.dispatch.resume_session.is_some();
                self.claude
                    .as_mut()
                    .ok_or_else(missing_driver)?
                    .evidence
                    .select(path, resume)?;
            }
        }
        self.drain_claude()?;
        if raw == "Stop" && self.state == State::Active {
            // The hook can reach the broker ahead of Claude's buffered closing row.
            let deadline = Instant::now() + Duration::from_millis(500);
            while self.claude.as_ref().is_some_and(|claude| {
                claude
                    .assistant
                    .as_ref()
                    .is_none_or(|assistant| assistant.text.is_empty())
            }) && hook["last_assistant_message"]
                .as_str()
                .is_some_and(|text| !text.is_empty())
                && Instant::now() < deadline
            {
                sleep(Duration::from_millis(20)).await;
                self.drain_claude()?;
            }
        }
        let provenance = self
            .claude
            .as_mut()
            .ok_or_else(missing_driver)?
            .evidence
            .hook(envelope, raw)?;
        match raw {
            "SessionStart" => self.claude_session(session, &provenance)?,
            "UserPromptSubmit" => {
                self.claude_prompt(&claude::human_text(&hook["prompt"]), &provenance)?
            }
            "Stop" => {
                return self.claude_stop_hook(hook, envelope.get("mailStopDecision"), &provenance);
            }
            "SessionEnd" => {
                if matches!(
                    hook["reason"].as_str(),
                    Some("prompt_input_exit" | "logout" | "clear")
                ) {
                    self.continuation = None;
                    self.emit(claude::event(
                        "continuation.cleared",
                        json!({"reason":hook["reason"]}),
                        &provenance,
                    ))?;
                }
                if self.state == State::Active {
                    if self
                        .claude
                        .as_ref()
                        .is_some_and(|driver| driver.structured.is_some())
                    {
                        self.claude_terminal(
                            "failed",
                            Some("Structured output ended before Stop validation cleared"),
                            &provenance,
                        )?;
                    } else {
                        self.claude_terminal("interrupted", Some("session_end"), &provenance)?;
                    }
                }
            }
            "Notification" => {
                self.claude_emit(
                    "driver.notice",
                    json!({
                        "message":hook["message"].as_str().unwrap_or("notification"),
                        "data":{"rawHook":hook}
                    }),
                    &provenance,
                )?;
                if hook["notification_type"] == "idle_prompt"
                    && self.state == State::Active
                    && self.claude.as_ref().is_some_and(|driver| driver.api_error)
                {
                    self.claude_terminal("failed", Some("Claude provider API error"), &provenance)?;
                }
            }
            "PermissionRequest" | "PermissionResolved" => {
                self.claude_permission(raw, hook, &provenance)?
            }
            "PostToolUse" | "PostToolUseFailure" => {
                self.claude_resolve_tool_permission(raw, hook, &provenance)?;
                if hook["tool_name"] == "AskUserQuestion" {
                    self.claude.as_mut().ok_or_else(missing_driver)?.question = false;
                }
            }
            "PreToolUse" if hook["tool_name"] == "AskUserQuestion" => {
                self.claude.as_mut().ok_or_else(missing_driver)?.question = true;
            }
            "StatusLine" => self.claude_context(hook, &provenance)?,
            _ => {}
        }
        Ok(None)
    }

    fn claude_session(&mut self, session: Option<&str>, evidence: &Value) -> io::Result<()> {
        let Some(session) = session else {
            return Ok(());
        };
        let continuation = json!({"provider":"anthropic","kind":"session","key":session});
        if self.continuation.as_ref() != Some(&continuation) {
            self.continuation = Some(continuation.clone());
            self.emit(claude::event(
                "continuation.updated",
                continuation,
                evidence,
            ))?;
        }
        if self.state != State::Initialize {
            return Ok(());
        }
        self.state = State::Ready;
        self.deadline = None;
        self.emit(Event::new("invocation.ready", json!({"state":"ready"})))?;
        if let Some(input) = self.dispatch.initial_input.take() {
            self.register_initial_submission(&input.id)?;
            self.queue_claude_turn(input)?;
        }
        self.reply_started()
    }

    fn claude_prompt(&mut self, prompt: &str, evidence: &Value) -> io::Result<()> {
        if self.state == State::Active || !matches!(self.state, State::Ready | State::TurnStart) {
            return Ok(());
        }
        let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
        let owned = driver
            .pending
            .as_ref()
            .is_some_and(|pending| pending.matches(prompt));
        let mut pending = if owned { driver.pending.take() } else { None };
        driver.structured = pending
            .as_mut()
            .and_then(|pending| pending.structured.take());
        driver.counter += 1;
        let turn = format!("turn_{}_{}", self.dispatch.invocation_id, driver.counter);
        // A launch-carried prompt and operator input have no broker admission.
        // The committed prompt hook gives them their native execution identity.
        let submission = pending.as_ref().map(|input| input.id.clone()).or_else(|| {
            (!prompt.is_empty()).then(|| {
                format!(
                    "human_submission_{}_{}",
                    self.dispatch.invocation_id, driver.counter
                )
            })
        });
        self.input_id = pending.as_ref().map(|pending| pending.id.clone());
        self.turn_id = Some(turn.clone());
        self.observed_turn = true;
        self.state = State::Active;
        if !owned {
            self.turn_policy = "open".into();
        }
        self.arm(self.dispatch.turn_timeout);
        self.turn_manifests.push(json!({
            "invocationId":self.dispatch.invocation_id,"turnId":turn,
            "policy":self.turn_policy,"submissionIds":submission.iter().collect::<Vec<_>>()
        }));
        let mut payload = json!({"turnId":turn,"source":"hook-observed"});
        if let Some(input) = &pending {
            payload["inputId"] = json!(input.id);
            self.emit(
                admission(
                    "input.accepted",
                    json!({"inputId":input.id,"disposition":"started"}),
                )
                .field("inputId", input.id.as_str()),
            )?;
        }
        self.claude_emit("turn.started", payload, evidence)?;
        if let Some(id) = submission {
            self.claude_emit(
                "submission.executed",
                json!({"submissionId":id,"turnId":turn}),
                evidence,
            )?;
        }
        Ok(())
    }

    fn claude_stop_hook(
        &mut self,
        hook: &Value,
        mail: Option<&Value>,
        evidence: &Value,
    ) -> io::Result<Option<Value>> {
        if self.state != State::Active {
            return Ok(mail.cloned());
        }
        let text = hook["last_assistant_message"].as_str().unwrap_or("");
        let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
        let mut normalized = None;
        if let Some(gate) = &mut driver.structured {
            match gate.validate(text) {
                Ok(value) => normalized = Some(value),
                Err(reason) => {
                    gate.attempts += 1;
                    let attempts = gate.attempts;
                    let reason = format!("Structured output validation failed: {reason}");
                    let feedback = mail.and_then(|mail| mail["reason"].as_str()).map_or_else(
                        || reason.clone(),
                        |mail| format!("{reason}\n\nMailbox drain is also required:\n{mail}"),
                    );
                    let decision =
                        (attempts < 3).then(|| json!({"decision":"block","reason":feedback}));
                    let mut data = json!({"attempts":attempts});
                    if let Some(decision) = &decision {
                        data["callbackResponse"] = json!(decision.to_string());
                    }
                    self.claude_emit(
                        "driver.notice",
                        json!({
                            "message":reason,"code":"structured_output_validation_retry","data":data
                        }),
                        evidence,
                    )?;
                    if decision.is_some() {
                        return Ok(decision);
                    }
                    self.claude_terminal("failed", Some(&reason), evidence)?;
                    return Ok(None);
                }
            }
        }
        if mail.is_some() {
            return Ok(mail.cloned());
        }
        if self.claude.as_ref().is_some_and(|driver| driver.api_error) {
            self.claude_terminal("failed", Some("Claude provider API error"), evidence)?;
            return Ok(None);
        }
        if let Some(normalized) = normalized {
            let assistant = self
                .claude
                .as_mut()
                .ok_or_else(missing_driver)?
                .assistant
                .take();
            self.claude_final_message(&normalized, assistant, evidence)?;
        } else if !self.flush_claude_assistant(true)? && !text.is_empty() {
            self.claude_final_message(text, None, evidence)?;
        }
        self.claude_terminal("completed", None, evidence)?;
        Ok(None)
    }

    fn claude_final_message(
        &mut self,
        text: &str,
        assistant: Option<Assistant>,
        hook: &Value,
    ) -> io::Result<()> {
        let (id, provenance) = match assistant {
            Some(assistant) if assistant.text.trim() == text => {
                (assistant.id, assistant.provenance)
            }
            _ => (
                format!("msg_{}", uuid::Uuid::new_v4().simple()),
                hook.clone(),
            ),
        };
        self.claude_emit(
            "assistant.message.completed",
            json!({
                "messageId":id,"content":[{"type":"text","text":text}],"final":true
            }),
            &provenance,
        )
    }

    fn claude_terminal(
        &mut self,
        status: &str,
        reason: Option<&str>,
        evidence: &Value,
    ) -> io::Result<()> {
        let Some(turn) = self.turn_id.clone() else {
            return Ok(());
        };
        let mut payload = json!({"turnId":turn,"status":status});
        let kind = match status {
            "failed" => {
                payload["message"] = json!(reason.unwrap_or("Claude turn failed"));
                if self
                    .claude
                    .as_ref()
                    .is_some_and(|driver| driver.structured.is_some())
                {
                    payload["code"] = json!("StructuredOutputValidationFailed");
                }
                "turn.failed"
            }
            "interrupted" => {
                if let Some(reason) = reason {
                    payload["reason"] = json!(reason);
                }
                "turn.interrupted"
            }
            _ => "turn.completed",
        };
        self.claude_emit(kind, payload, evidence)?;
        if status == "completed" {
            self.turns_completed += 1;
        }
        if status == "interrupted" {
            for (_, interrupt) in std::mem::take(&mut self.interrupts) {
                self.finish_interrupt(interrupt, None)?;
            }
        }
        let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
        driver.api_error = false;
        driver.assistant = None;
        driver.structured = None;
        driver.permissions.clear();
        driver.question = false;
        self.turn_id = None;
        self.input_id = None;
        self.observed_turn = false;
        self.preempt_interrupt_turn = None;
        self.state = if driver.pending.as_ref().is_some_and(|pending| pending.own) {
            State::TurnStart
        } else {
            State::Ready
        };
        self.deadline = None;
        Ok(())
    }

    fn claude_context(&mut self, hook: &Value, evidence: &Value) -> io::Result<()> {
        let window = &hook["context_window"];
        let current = &window["current_usage"];
        let used = [
            "input_tokens",
            "cache_read_input_tokens",
            "cache_creation_input_tokens",
            "output_tokens",
        ]
        .into_iter()
        .try_fold(0_u64, |sum, key| sum.checked_add(current[key].as_u64()?));
        let Some(used) = used else {
            return Ok(());
        };
        let mut context = json!({"usedTokens":used});
        if let Some(size) = window["context_window_size"]
            .as_u64()
            .filter(|size| *size > 0)
        {
            context["windowTokens"] = json!(size);
        }
        let model = hook["model"]["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .map(|id| {
                if id.ends_with(']') {
                    id.rsplit_once('[').map_or(id, |(base, _)| base)
                } else {
                    id
                }
            });
        let reading = (context.clone(), model.map(str::to_owned));
        let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
        if driver.context.as_ref() != Some(&reading) {
            driver.context = Some(reading);
            self.normalizer.context = Some(context.clone());
            let mut payload = json!({"usage":window,"context":context});
            if let Some(id) = model {
                payload["model"] = json!({"id":id,"source":"provider-response"});
            }
            self.claude_emit("usage.updated", payload, evidence)?;
        }

        Ok(())
    }

    fn claude_permission(&mut self, raw: &str, hook: &Value, evidence: &Value) -> io::Result<()> {
        let id = match hook["permission_request_id"]
            .as_str()
            .or_else(|| hook["tool_use_id"].as_str())
        {
            Some(id) => id.to_owned(),
            None if raw == "PermissionRequest" && hook["tool_name"].is_string() => {
                format!("permission_{}", uuid::Uuid::new_v4().simple())
            }
            None => return Ok(()),
        };
        let permissions = &mut self.claude.as_mut().ok_or_else(missing_driver)?.permissions;
        if raw == "PermissionRequest" {
            let payload = json!({"permissionRequestId":id,"kind":hook["kind"].as_str().unwrap_or("tool"),
                "subjectDisplay":hook.get("subject_display").cloned().unwrap_or_else(|| json!({
                    "toolName":hook["tool_name"],"input":hook["tool_input"]
                })),
                "defaultDecision":hook["default_decision"].as_str().unwrap_or("deny")});
            if permissions.insert(id.to_owned(), payload.clone()).is_none() {
                self.claude_emit("permission.requested", payload, evidence)?;
            }
        } else if permissions.remove(&id).is_some() {
            self.claude_emit(
                "permission.resolved",
                json!({"permissionRequestId":id,
                "decision":hook["decision"].as_str().unwrap_or("allow"),
                "decidedBy":hook["decided_by"].as_str().unwrap_or("user")}),
                evidence,
            )?;
        }
        Ok(())
    }

    fn claude_resolve_tool_permission(
        &mut self,
        raw: &str,
        hook: &Value,
        evidence: &Value,
    ) -> io::Result<()> {
        let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
        let mut matching = driver.permissions.iter().filter(|(id, payload)| {
            hook["tool_use_id"].as_str() == Some(id.as_str())
                || (hook["tool_name"].is_string()
                    && payload["subjectDisplay"]["toolName"] == hook["tool_name"]
                    && payload["subjectDisplay"]["input"] == hook["tool_input"])
        });
        let Some(id) = matching.next().map(|(id, _)| id.clone()) else {
            return Ok(());
        };
        if matching.next().is_some() {
            return Ok(());
        }
        let response = json!({"permission_request_id":id,
            "decision":if raw == "PostToolUse" { "allow" } else { "deny" },"decided_by":"user"});
        self.claude_permission("PermissionResolved", &response, evidence)
    }

    fn claude_emit(
        &mut self,
        kind: &'static str,
        payload: Value,
        evidence: &Value,
    ) -> io::Result<()> {
        self.emit(
            claude::event(kind, payload, evidence)
                .optional_field("turnId", self.turn_id.as_deref())
                .optional_field("inputId", self.input_id.as_deref()),
        )
    }

    pub(super) fn drain_claude(&mut self) -> io::Result<()> {
        let records = self
            .claude
            .as_mut()
            .ok_or_else(missing_driver)?
            .evidence
            .read()?;
        for (row, provenance) in records {
            if row["isSidechain"] == true
                || row["sessionId"].as_str().is_some_and(|session| {
                    self.continuation
                        .as_ref()
                        .is_some_and(|key| key["key"] != session)
                })
            {
                continue;
            }
            let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
            if row["uuid"]
                .as_str()
                .is_some_and(|id| !driver.seen.insert(id.to_owned()))
            {
                continue;
            }
            match row["type"].as_str() {
                Some("assistant") if self.state == State::Active => {
                    self.claude_assistant(&row, &provenance)?
                }
                Some("user") => self.claude_user(&row, &provenance)?,
                Some("attachment") if row["attachment"]["type"] == "queued_command" => {
                    let attachment = &row["attachment"];
                    let prompt = claude::human_text(&attachment["prompt"]);
                    if !self.claude_absorb(&prompt, &provenance)?
                        && attachment["origin"]["kind"] == "human"
                        && !prompt.is_empty()
                    {
                        // A person sent this mid-turn; no broker submission owns it.
                        self.claude
                            .as_mut()
                            .ok_or_else(missing_driver)?
                            .absorbed_prompt = Some(prompt.clone());
                        self.emit(
                            claude::event(
                                "user.message",
                                json!({"role":"user","content":prompt}),
                                &provenance,
                            )
                            .optional_field("turnId", self.turn_id.as_deref()),
                        )?;
                    }
                }
                Some("queue-operation") => self.claude_queue(&row, &provenance)?,
                _ => {}
            }
        }
        Ok(())
    }

    fn claude_assistant(&mut self, row: &Value, evidence: &Value) -> io::Result<()> {
        let message = &row["message"];
        if row["isApiErrorMessage"] == true {
            self.claude.as_mut().ok_or_else(missing_driver)?.api_error = true;
            return self.claude_emit(
                "diagnostic",
                json!({
                    "level":"error","source":"harness","message":claude::text(&message["content"])
                }),
                evidence,
            );
        }
        let Some(id) = message["id"].as_str().or_else(|| row["uuid"].as_str()) else {
            return Ok(());
        };
        let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
        driver.api_error = false;
        let first = driver.messages.insert(id.to_owned());
        if driver
            .assistant
            .as_ref()
            .is_some_and(|current| current.id != id)
        {
            self.flush_claude_assistant(false)?;
        }
        if first {
            self.claude_emit(
                "assistant.message.started",
                json!({"messageId":id}),
                evidence,
            )?;
            if let Some(usage) = message.get("usage") {
                let mut payload = json!({"usage":usage});
                if let Some(model) = message["model"].as_str() {
                    payload["model"] = json!({"id":model,"source":"provider-response"});
                }
                self.claude_emit("usage.updated", payload, evidence)?;
            }
        }
        let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
        let assistant = driver.assistant.get_or_insert_with(|| Assistant {
            id: id.to_owned(),
            text: String::new(),
            provenance: evidence.clone(),
        });
        let Some(blocks) = message["content"].as_array() else {
            return Ok(());
        };
        for block in blocks {
            match block["type"].as_str() {
                Some("text") => assistant
                    .text
                    .push_str(block["text"].as_str().unwrap_or("")),
                Some("tool_use") => {}
                _ => {}
            }
        }
        if !assistant.text.is_empty() {
            assistant.provenance = evidence.clone();
        }
        for block in blocks {
            let Some(tool_id) = block["id"].as_str().filter(|_| block["type"] == "tool_use") else {
                continue;
            };
            let name = block["name"].as_str().unwrap_or("tool");
            let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
            if driver
                .tools
                .insert(tool_id.to_owned(), name.to_owned())
                .is_none()
            {
                let event = tool_started(tool_id, name, block.get("input"));
                self.claude_emit(event.kind, event.payload, evidence)?;
            }
        }
        if row["isAbortedMidStream"] == true {
            self.flush_claude_assistant(false)?;
        }
        Ok(())
    }

    fn claude_user(&mut self, row: &Value, evidence: &Value) -> io::Result<()> {
        let content = &row["message"]["content"];
        let human = row["origin"]["kind"] == "human" && row["isMeta"] != true;
        let text = if human {
            claude::human_text(content)
        } else {
            claude::text(content)
        };
        if matches!(self.state, State::Ready | State::TurnStart) {
            let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
            // Claude can fire UserPromptSubmit during the prior turn, then
            // drain the queue into a fresh turn without firing a second hook.
            // Dequeue plus the matching native user row is the next bracket.
            // Claude names no text for a message it queued as content blocks.
            let matches_dequeue = driver.dequeued.front().is_some_and(|dequeued| {
                if dequeued.is_empty() {
                    human && !text.is_empty()
                } else {
                    text.contains(dequeued.trim())
                }
            });
            if row["isMeta"] == true || !matches_dequeue {
                return Ok(());
            }
            driver.dequeued.pop_front();
            self.claude_prompt(&text, evidence)?;
        }
        if self.state != State::Active {
            return Ok(());
        }
        self.flush_claude_assistant(false)?;
        for block in content.as_array().into_iter().flatten() {
            let Some(id) = block["tool_use_id"]
                .as_str()
                .filter(|_| block["type"] == "tool_result")
            else {
                continue;
            };
            let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
            let name = driver.tools.remove(id).unwrap_or_else(|| "tool".to_owned());
            let result = claude::text(&block["content"]);
            self.claude_emit("tool.call.completed", json!({"toolCallId":id,"name":name,
                "isError":block["is_error"] == true,"result":{"content":[{"type":"text","text":result}]}}), evidence)?;
        }
        if text.starts_with("[Request interrupted by user")
            || row["interruptedMessageId"].is_string()
        {
            return self.claude_terminal(
                "interrupted",
                Some("request_interrupted_by_user"),
                evidence,
            );
        }
        if text.is_empty() || row["isMeta"] == true {
            return Ok(());
        }
        let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
        // The hook already opened this prompt's turn, so its dequeue is spent.
        if human && driver.dequeued.front().is_some_and(String::is_empty) {
            driver.dequeued.pop_front();
        }
        if driver
            .absorbed_prompt
            .take()
            .is_some_and(|prompt| prompt.trim() == text.trim())
            || self.claude_absorb(&text, evidence)?
        {
            return Ok(());
        }
        let mut payload = json!({"role":"user","content":text});
        if let Some(input) = &self.input_id {
            payload["inputId"] = json!(input);
        }
        self.claude_emit("user.message", payload, evidence)
    }

    fn claude_queue(&mut self, row: &Value, evidence: &Value) -> io::Result<()> {
        let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
        match row["operation"].as_str() {
            Some("enqueue") => {
                driver
                    .native_queue
                    .push_back(claude::human_text(&row["content"]));
            }
            Some("dequeue") => {
                if let Some(prompt) = driver.native_queue.pop_front() {
                    driver.dequeued.push_back(prompt);
                }
            }
            Some("remove") => {
                let content = claude::human_text(&row["content"]);
                let queue = &driver.native_queue;
                if let Some(index) = queue
                    .iter()
                    .position(|prompt| prompt == &content)
                    .or_else(|| queue.iter().position(String::is_empty))
                {
                    driver.native_queue.remove(index);
                }
            }
            Some("popAll") => {
                let recalled = claude::text(&row["content"]);
                driver
                    .native_queue
                    .retain(|prompt| !recalled.contains(prompt.trim()));
                if let Some(pending) = driver.pending.take_if(|pending| pending.matches(&recalled))
                {
                    self.emit(
                        claude::event(
                            "submission.cancelled",
                            json!({"submissionId":pending.id,"reason":"recalled"}),
                            evidence,
                        )
                        .field("inputId", pending.id.as_str()),
                    )?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn claude_absorb(&mut self, prompt: &str, evidence: &Value) -> io::Result<bool> {
        let Some(turn) = self.turn_id.clone() else {
            return Ok(false);
        };
        let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
        let Some(pending) = driver
            .pending
            .take_if(|pending| !pending.own && pending.matches(prompt))
        else {
            return Ok(false);
        };
        driver.absorbed_prompt = Some(prompt.to_owned());
        let content = if claude::holds_more_than(prompt, pending.prompt.trim()) {
            prompt
        } else {
            pending.body.as_str()
        };
        if let Some(manifest) = self.turn_manifests.last_mut()
            && let Some(ids) = manifest["submissionIds"].as_array_mut()
        {
            ids.push(json!(pending.id));
        }
        for (kind, payload) in [
            (
                "user.message",
                json!({"role":"user","content":content,"inputId":pending.id}),
            ),
            (
                "submission.absorbed",
                json!({"submissionId":pending.id,"turnId":turn}),
            ),
        ] {
            self.emit(
                claude::event(kind, payload, evidence)
                    .field("turnId", turn.as_str())
                    .field("inputId", pending.id.as_str()),
            )?;
        }
        Ok(true)
    }

    fn flush_claude_assistant(&mut self, final_message: bool) -> io::Result<bool> {
        let driver = self.claude.as_mut().ok_or_else(missing_driver)?;
        let Some(assistant) = driver.assistant.take() else {
            return Ok(false);
        };
        if assistant.text.is_empty() || (final_message && driver.structured.is_some()) {
            return Ok(false);
        }
        self.claude_emit(
            "assistant.message.completed",
            json!({"messageId":assistant.id,
            "content":[{"type":"text","text":assistant.text}],"final":final_message}),
            &assistant.provenance,
        )?;
        Ok(true)
    }

    pub(super) fn cancel_claude_pending(&mut self) -> io::Result<()> {
        if let Some(input) = self
            .claude
            .as_mut()
            .and_then(|driver| driver.pending.take())
        {
            self.emit(cancellation(&input.id, input.written))?;
        }
        Ok(())
    }
}

pub(super) fn exit_payload(status: &Value) -> Value {
    let mut payload = json!({});
    if let Some(code) = status["code"].as_i64() {
        payload["exitCode"] = json!(code);
    }
    if let Some(signal) = status["signal"].as_i64() {
        let name = match signal as libc::c_int {
            libc::SIGTERM => "SIGTERM",
            libc::SIGKILL => "SIGKILL",
            libc::SIGINT => "SIGINT",
            libc::SIGHUP => "SIGHUP",
            _ => "UNKNOWN",
        };
        payload["signal"] = json!(name);
    }
    payload
}
