//! Presented turns are observed, with ownership resolved from committed
//! provider items independently of queue admission and steer receipts.
use std::{
    collections::{HashSet, VecDeque},
    io,
};

use serde_json::{Value, json};

use crate::{
    codex,
    events::{self, Event},
    presentation::Notice,
    protocol::{DRIVER, Error, TurnInput},
};

use super::{Invocation, State, codex_runtime::missing_codex_transcript, projection::admission};

#[derive(Default)]
pub(super) struct PresentedTurn {
    pending: Option<String>,
    pending_policy: Option<String>,
    queue_request: Option<(u64, String)>,
    queued_id: Option<String>,
    attributed: bool,
    closed_turns: HashSet<String>,
    started_by_steers: Vec<String>,
    seen_user_items: HashSet<String>,
    interrupted: bool,
    startup: Option<Startup>,
}

enum Startup {
    Hooks(u32),
    Trust(u32),
    List(u32, Inventory),
    Delete(u32, String, VecDeque<String>),
}

#[derive(Default)]
struct Inventory {
    ids: VecDeque<String>,
    seen_ids: HashSet<String>,
    cursors: HashSet<String>,
}

impl Inventory {
    fn append(&mut self, result: &Value) -> io::Result<Option<String>> {
        let entries = result["data"]
            .as_array()
            .ok_or_else(|| io::Error::other("Invalid Codex queue/list data"))?;
        for entry in entries {
            let id = queue_id(entry)
                .ok_or_else(|| io::Error::other("Codex queue/list entry lacks an ID"))?;
            if !self.seen_ids.insert(id.into()) {
                return Err(io::Error::other("Duplicate Codex queue/list entry"));
            }
            self.ids.push_back(id.into());
        }
        match result.get("nextCursor") {
            Some(Value::Null) => Ok(None),
            Some(Value::String(cursor))
                if !cursor.is_empty() && self.cursors.insert(cursor.clone()) =>
            {
                Ok(Some(cursor.clone()))
            }
            _ => Err(io::Error::other(
                "Invalid or repeated Codex queue/list cursor",
            )),
        }
    }
}

fn queue_id(value: &Value) -> Option<&str> {
    [
        &value["queuedSubmissionId"],
        &value["id"],
        &value["queuedSubmission"]["id"],
        &value["submission"]["id"],
    ]
    .into_iter()
    .filter_map(Value::as_str)
    .find(|id| !id.is_empty())
}

impl Invocation {
    pub(super) fn presented_startup_stage(&self) -> Option<&'static str> {
        match self.presented_turn.startup.as_ref()? {
            Startup::Hooks(_) | Startup::Trust(_) => Some("hook-trust"),
            Startup::List(..) | Startup::Delete(..) => Some("thread-resume"),
        }
    }

    pub(super) fn owns_provider_queue_slot(&self) -> bool {
        self.presented_turn.pending.is_some()
            || self.presented_turn.queue_request.is_some()
            || self
                .claude
                .as_ref()
                .is_some_and(|driver| driver.pending.is_some() || driver.blocked())
    }

    pub(super) fn report_surface(&mut self) -> io::Result<()> {
        if let Some(host) = &self.presentation {
            let raw_type = if host.surface["kind"] == "hrcpty-socket" {
                "hrcpty.surface"
            } else {
                "tmux.surface"
            };
            self.emit(
                Event::new("terminal.surface.reported", host.surface.clone())
                    .field("driver", json!({"kind":DRIVER,"rawType":raw_type})),
            )?;
        }
        Ok(())
    }

    pub(super) async fn presentation_notice(&mut self, notice: Option<Notice>) -> io::Result<()> {
        match notice {
            Some(Notice::Control(value))
                if value["type"] == "app-server-renderer.quit"
                    && value["reason"] == "prompt_input_exit" =>
            {
                self.continuation = None;
                self.emit(
                    Event::new(
                        "continuation.cleared",
                        json!({"reason":"prompt_input_exit"}),
                    )
                    .field(
                        "driver",
                        json!({"kind":DRIVER,"rawType":"app-server-renderer.quit"}),
                    ),
                )?;
                self.stop(&json!("prompt_input_exit")).await?;
                Ok(())
            }
            Some(Notice::Control(value)) if value["type"] == "app-server-renderer.stderr" => {
                if let Some(line) = value["line"]
                    .as_str()
                    .filter(|line| !line.trim().is_empty())
                {
                    self.diagnostic("info", line)?;
                }
                Ok(())
            }
            Some(Notice::Control(value)) if value["type"] == "app-server-renderer.exited" => {
                self.diagnostic("error", "Codex app-server renderer exited unexpectedly")
            }
            Some(Notice::Hook(envelope, receipt)) => {
                let line = serde_json::to_string(&envelope)?;
                let result = self
                    .transcript
                    .as_mut()
                    .ok_or_else(missing_codex_transcript)
                    .and_then(|transcript| transcript.commit_hook(&line));
                if let Err(error) = &result {
                    self.diagnostic(
                        "error",
                        &format!("Could not commit Codex hook evidence: {error}"),
                    )?;
                }
                let decision = (envelope["hookData"]["hook_event_name"] == "Stop")
                    .then(|| envelope.get("mailStopDecision").cloned())
                    .flatten();
                let _ = receipt.send(result.map(|()| decision));
                Ok(())
            }
            Some(Notice::Diagnostic(level, message, data)) => self.emit(Event::new(
                "diagnostic",
                json!({
                    "level":level, "source":"driver","message":message,"data":data
                }),
            )),
            _ => Ok(()),
        }
    }

    pub(super) async fn start_hook_trust(&mut self) -> io::Result<()> {
        self.presented_turn.startup = Some(Startup::Hooks(101));
        self.arm(self.dispatch.startup_timeout);
        self.send(101, "hooks/list", json!({})).await
    }

    async fn after_trust(&mut self) -> io::Result<()> {
        if self.dispatch.resume_thread_id.is_some() {
            self.presented_turn.startup = Some(Startup::List(103, Inventory::default()));
            self.arm(self.dispatch.startup_timeout);
            return self
                .send(
                    103,
                    "thread/queue/list",
                    json!({"threadId":self.dispatch.resume_thread_id}),
                )
                .await;
        }
        self.start_or_resume().await
    }

    async fn delete_next(&mut self, id: u32, mut remaining: VecDeque<String>) -> io::Result<()> {
        let Some(queued) = remaining.pop_front() else {
            return self.start_or_resume().await;
        };
        let params = json!({"threadId":self.dispatch.resume_thread_id,"queuedSubmissionId":queued});
        self.presented_turn.startup = Some(Startup::Delete(id, queued, remaining));
        self.send(id, "thread/queue/delete", params).await
    }

    pub(super) async fn presented_rpc(&mut self, frame: &Value) -> io::Result<bool> {
        if let Some(stage) = self.presented_turn.startup.take() {
            let id = match &stage {
                Startup::Hooks(id)
                | Startup::Trust(id)
                | Startup::List(id, _)
                | Startup::Delete(id, _, _) => *id,
            };
            if frame["id"] != id {
                self.presented_turn.startup = Some(stage);
                return Ok(false);
            }
            let Some(result) = frame.get("result").filter(|_| frame.get("error").is_none()) else {
                let action = match stage {
                    Startup::Hooks(_) | Startup::Trust(_) => "hook trust",
                    Startup::List(..) => "resume queue inspection",
                    Startup::Delete(..) => "resume queue deletion",
                };
                self.fail(
                    Error::new(-32005, format!("Codex {action} failed: {}", frame["error"])),
                    json!({}),
                )
                .await?;
                return Ok(true);
            };
            match stage {
                Startup::Hooks(_) => {
                    let mut edits = Vec::new();
                    untrusted_hooks(result, &mut edits);
                    if edits.is_empty() {
                        self.after_trust().await?;
                    } else {
                        self.presented_turn.startup = Some(Startup::Trust(102));
                        self.send(
                            102,
                            "config/batchWrite",
                            json!({
                                "edits":edits,"mergeStrategy":"upsert","reloadUserConfig":true
                            }),
                        )
                        .await?;
                    }
                }
                Startup::Trust(_) => self.after_trust().await?,
                Startup::List(id, mut inventory) => match inventory.append(result) {
                    Ok(Some(cursor)) => {
                        self.presented_turn.startup = Some(Startup::List(id + 1, inventory));
                        self.send(
                            id + 1,
                            "thread/queue/list",
                            json!({"threadId":self.dispatch.resume_thread_id,"cursor":cursor}),
                        )
                        .await?;
                    }
                    Ok(None) => self.delete_next(id + 1, inventory.ids).await?,
                    Err(error) => {
                        self.fail(Error::new(-32005, error.to_string()), json!({}))
                            .await?
                    }
                },
                Startup::Delete(id, queued, remaining) => {
                    self.emit(Event::new("diagnostic", json!({
                        "level":"info","source":"driver","message":"Removed stale Codex queued input before resume",
                        "data":{"queuedSubmissionId":queued}
                    })))?;
                    self.delete_next(id + 1, remaining).await?;
                }
            }
            return Ok(true);
        }
        if !self
            .presented_turn
            .queue_request
            .as_ref()
            .is_some_and(|(id, _)| frame["id"] == *id)
        {
            return Ok(false);
        }
        let Some((_, id)) = self.presented_turn.queue_request.take() else {
            return Ok(false);
        };
        if let Some(queued) = frame.get("result").and_then(queue_id) {
            self.emit(Event::new("driver.notice", json!({
                "message":"Codex queued input accepted","code":"codex_tui_queue_add_ack","data":{"queuedSubmissionId":queued}
            })).field("inputId", id.as_str())
               .field("driver", json!({"kind":DRIVER,"rawType":"thread/queue/add.response"})))?;
            if self.presented_turn.pending.as_deref() == Some(&id) {
                self.presented_turn.queued_id = Some(queued.into());
                self.restart_interrupted_queue().await?;
            }
            self.reply_started()?;
            if self.state == State::TurnStart && self.presented_turn.pending.is_none() {
                self.state = State::Ready;
                self.deadline = None;
            }
        } else if self.presented_turn.pending.as_deref() == Some(&id) {
            self.presented_turn.pending = None;
            self.submission_event(
                "submission.rejected",
                &id,
                json!({"reason":"execution-failed"}),
            )?;
            self.fail(
                Error::new(
                    -32005,
                    format!("Codex queue admission failed: {}", frame["error"]),
                ),
                json!({}),
            )
            .await?;
        } else {
            // Committed ownership already settled this submission.
            self.reply_started()?;
        }
        Ok(true)
    }

    pub(super) async fn start_presented_turn(&mut self, input: TurnInput) -> io::Result<()> {
        let Some(thread) = self.thread_key() else {
            return self
                .fail(
                    Error::new(-32005, "Codex thread is absent at queue admission"),
                    json!({}),
                )
                .await;
        };
        let params = json!({
            "threadId":thread,
            "input":codex::input_parts(&input.text, input.images.iter().chain(&self.dispatch.default_images)),
            "clientUserMessageId":input.id
        });
        self.emit(
            Event::new(
                "input.accepted",
                json!({"inputId":input.id,"disposition":"started"}),
            )
            .field("inputId", input.id.as_str()),
        )?;
        let rpc = self.next_rpc();
        self.presented_turn.pending = Some(input.id.clone());
        self.presented_turn.pending_policy = Some(self.turn_policy.clone());
        self.presented_turn.queue_request = Some((rpc, input.id));
        self.state = State::TurnStart;
        self.arm(self.dispatch.turn_timeout);
        self.write_native(json!({"id":rpc,"method":"thread/queue/add","params":params}))
            .await
    }

    fn thread_key(&self) -> Option<&str> {
        self.continuation.as_ref()?.get("key")?.as_str()
    }

    pub(super) fn pending_presented_input(&mut self) -> Option<String> {
        self.presented_turn.pending.take()
    }

    fn attribute(
        &mut self,
        turn: &str,
        owner: &str,
        origin: &str,
        provenance: &Value,
    ) -> io::Result<()> {
        self.presented_turn.attributed = true;
        let own = owner == "own";
        if own {
            self.input_id = self.presented_turn.pending.take();
            if let Some(policy) = self.presented_turn.pending_policy.take() {
                self.turn_policy = policy;
            }
            self.presented_turn.queued_id = None;
        } else {
            self.turn_policy = "open".into();
        }
        let mut payload = json!({"turnId":turn,"ownership":owner,"origin":origin});
        if let Some(id) = &self.input_id {
            payload["inputId"] = json!(id);
        }
        self.emit(
            Event::new("turn.attributed", payload)
                .field("turnId", turn)
                .optional_field("inputId", self.input_id.as_deref())
                .field("provenance", provenance.clone()),
        )?;
        let mut submissions = std::mem::take(&mut self.presented_turn.started_by_steers);
        if let Some(id) = self.input_id.clone() {
            submissions.insert(0, id.clone());
            self.emit(
                admission(
                    "submission.executed",
                    json!({"submissionId":id,"turnId":turn}),
                )
                .field("turnId", turn)
                .field("inputId", id),
            )?;
        }
        self.turn_manifests.push(json!({
            "invocationId":self.dispatch.invocation_id,"turnId":turn,"policy":self.turn_policy,
            "submissionIds":submissions
        }));
        Ok(())
    }

    fn start_observed_turn(
        &mut self,
        turn: &str,
        provenance: &Value,
        method: &str,
    ) -> io::Result<()> {
        self.normalizer.begin_turn();
        self.turn_id = Some(turn.into());
        self.turn_policy = self
            .presented_turn
            .pending_policy
            .clone()
            .unwrap_or_else(|| "open".into());
        self.input_id = None;
        self.observed_turn = true;
        self.presented_turn.attributed = false;
        self.presented_turn.started_by_steers.clear();
        self.presented_turn.seen_user_items.clear();
        self.presented_turn.interrupted = false;
        self.state = State::Active;
        self.arm(self.dispatch.turn_timeout);
        self.emit(
            Event::new("turn.started", json!({"turnId":turn,"source":"observed"}))
                .field("turnId", turn)
                .field("provenance", provenance.clone())
                .field("driver", json!({"kind":DRIVER,"rawType":method})),
        )
    }

    pub(super) async fn presented_notification(
        &mut self,
        method: &str,
        params: &Value,
        provenance: Value,
    ) -> io::Result<()> {
        if !matches!(self.state, State::Active | State::Ready | State::TurnStart) {
            return Ok(());
        }
        if let Some(thread) = params["threadId"].as_str()
            && Some(thread) != self.thread_key()
        {
            return Ok(());
        }
        let Some(turn) = events::turn_id(params) else {
            for event in self.normalizer.notifications(method, params, &provenance) {
                self.emit(event)?;
            }
            return Ok(());
        };
        if self.presented_turn.closed_turns.contains(turn) {
            return Ok(());
        }
        if matches!(method, "turn/started" | "turn/completed" | "item/started")
            && self.state != State::Active
        {
            self.start_observed_turn(turn, &provenance, method)?;
        }
        if self.state != State::Active || self.turn_id.as_deref() != Some(turn) {
            return Ok(());
        }
        let item = &params["item"];
        if method == "item/started" {
            let user = item["type"] == "userMessage";
            if user
                && !item["id"]
                    .as_str()
                    .is_some_and(|id| self.presented_turn.seen_user_items.insert(id.into()))
            {
                return Ok(());
            }
            let steer = user && self.observe_steer(method, params, &provenance)?;
            if !steer && !self.presented_turn.attributed {
                if user {
                    let own = self
                        .presented_turn
                        .pending
                        .as_deref()
                        .is_some_and(|pending| item["clientId"] == pending);
                    self.attribute(
                        turn,
                        if own { "own" } else { "foreign" },
                        if own { "broker" } else { "human" },
                        &provenance,
                    )?;
                } else if self.presented_turn.pending.is_none()
                    && self.presented_turn.started_by_steers.is_empty()
                {
                    self.attribute(turn, "foreign", "autonomous", &provenance)?;
                }
            }
            if user && !steer {
                let content = item["text"]
                    .as_str()
                    .or(item["content"].as_str())
                    .map(str::to_owned)
                    .or_else(|| {
                        item["content"].as_array().map(|parts| {
                            parts
                                .iter()
                                .filter_map(|part| part["text"].as_str())
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                    })
                    .unwrap_or_default();
                let mut payload = json!({"role":"user","content":content});
                if let Some(input) = &self.input_id {
                    payload["inputId"] = json!(input);
                }
                self.emit(
                    Event::new("user.message", payload)
                        .field("turnId", turn)
                        .optional_field("inputId", self.input_id.as_deref())
                        .optional_field("itemId", item["id"].as_str())
                        .field("provenance", provenance.clone())
                        .field("driver", json!({"kind":DRIVER,"rawType":method})),
                )?;
            }
        }
        for event in self.normalizer.notifications(method, params, &provenance) {
            let terminal = event.kind.starts_with("turn.");
            let unresolved = terminal && !self.presented_turn.attributed;
            if unresolved {
                self.attribute(turn, "unknown", "unknown", &provenance)?;
            }
            let interrupted = event.kind == "turn.interrupted";
            if event.kind == "turn.completed" {
                self.turns_completed += 1;
            }
            self.emit(event.optional_field("inputId", self.input_id.as_deref()))?;
            if terminal {
                self.presented_turn.closed_turns.insert(turn.into());
                self.presented_turn.interrupted = interrupted;
                self.input_id = None;
                self.turn_id = None;
                self.observed_turn = false;
                self.fallback_steer();
                if unresolved && let Some(id) = self.presented_turn.pending.take() {
                    self.emit(
                        admission(
                            "submission.lost",
                            json!({
                                "submissionId":id,"reason":"turn-correlation-lost"
                            }),
                        )
                        .field("turnId", turn)
                        .field("inputId", id),
                    )?;
                    self.state = State::Ready; // The native terminal was already committed.
                    return self.fail(Error::new(-32005, "Codex turn completed without evidence correlating the pending submission"), json!({
                        "code":"submission_correlation_lost","reason":"submission-correlation-lost","retryable":false
                    })).await;
                }
                self.report_transcript()?;
                if self.owns_provider_queue_slot() {
                    self.state = State::TurnStart;
                    self.arm(self.dispatch.turn_timeout);
                    self.restart_interrupted_queue().await?;
                } else {
                    self.state = State::Ready;
                    self.deadline = None;
                }
            }
        }
        Ok(())
    }

    pub(super) fn record_presented_steer(&mut self, id: &str, turn: &str) {
        if let Some(manifest) = self
            .turn_manifests
            .last_mut()
            .filter(|manifest| manifest["turnId"] == turn)
            && let Some(ids) = manifest["submissionIds"].as_array_mut()
        {
            ids.push(json!(id));
        } else {
            self.presented_turn.started_by_steers.push(id.into());
        }
    }

    async fn restart_interrupted_queue(&mut self) -> io::Result<()> {
        if self.presented_turn.interrupted
            && !self.observed_turn
            && let (Some(thread), Some(id)) =
                (self.thread_key(), self.presented_turn.queued_id.as_deref())
        {
            let params = json!({"threadId":thread,"queuedSubmissionId":id});
            let rpc = self.next_rpc();
            self.presented_turn.interrupted = false;
            self.write_native(json!({"id":rpc,"method":"thread/queue/start","params":params}))
                .await?;
        }
        Ok(())
    }
}

fn untrusted_hooks(value: &Value, edits: &mut Vec<Value>) {
    if let Some(fields) = value.as_object() {
        let key = value["key"].as_str().or_else(|| value["hookKey"].as_str());
        let hash = value["trustedHash"]
            .as_str()
            .or_else(|| value["trusted_hash"].as_str())
            .or_else(|| value["hash"].as_str());
        if value["trusted"] == false
            && let (Some(key), Some(hash)) = (key, hash)
        {
            edits.push(json!({"keyPath":format!("hooks.state.{key}.trusted_hash"),"value":hash}));
        }
        fields
            .values()
            .for_each(|nested| untrusted_hooks(nested, edits));
    } else if let Some(values) = value.as_array() {
        values
            .iter()
            .for_each(|nested| untrusted_hooks(nested, edits));
    }
}
