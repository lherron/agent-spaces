//! Broker-held work, indexed by the original admission identity.
use std::{io, time::Duration};

use serde_json::{Value, json};
use tokio::time::Instant;

use crate::{Error, Invocation, State, Submission, protocol};

pub(super) struct HeldSubmission {
    pub(super) submission: Submission,
    pub(super) expires_at: Option<Instant>,
    pub(super) interrupt_turn: Option<String>,
    class: &'static str,
    ttl_ms: Value,
}

pub(super) struct Withdraw<'a> {
    key: &'static str,
    id: &'a str,
    reason: &'a str,
}

impl<'a> Withdraw<'a> {
    pub(super) fn parse(params: &'a Value) -> protocol::Result<Self> {
        let fields = protocol::object(params, "params")?;
        for key in fields.keys() {
            if !matches!(key.as_str(), "submissionId" | "envelopeId" | "reason") {
                return Err(Error::invalid(
                    &format!("params.{key}"),
                    "unexpected_key",
                    "field is not accepted",
                ));
            }
        }
        let key = match (
            fields.contains_key("submissionId"),
            fields.contains_key("envelopeId"),
        ) {
            (true, false) => "submissionId",
            (false, true) => "envelopeId",
            _ => {
                return Err(Error::invalid(
                    "params",
                    "invalid_selector",
                    "exactly one selector is required",
                ));
            }
        };
        Ok(Self {
            key,
            id: protocol::string(&params[key], &format!("params.{key}"))?,
            reason: protocol::string(&params["reason"], "params.reason")?,
        })
    }
}

impl Invocation {
    pub(super) fn hold_submission(
        &mut self,
        submission: Submission,
        class: &'static str,
        ttl: Option<Duration>,
        ttl_ms: &Value,
    ) -> io::Result<()> {
        let preempt = class == "preempt";
        let position = if preempt { 0 } else { self.broker_queue.len() };
        let id = submission.id.clone();
        let entry = HeldSubmission {
            submission,
            expires_at: ttl.map(|ttl| Instant::now() + ttl),
            interrupt_turn: if preempt && self.state == State::Active {
                self.turn_id.clone()
            } else {
                None
            },
            class,
            ttl_ms: ttl_ms.clone(),
        };
        self.broker_queue.insert(position, entry);
        let mut payload = json!({"class":class,"position":position});
        if !ttl_ms.is_null() {
            payload["ttlMs"] = ttl_ms.clone();
        }
        self.submission_event("queue.enqueued", &id, payload)
    }

    pub(super) fn queue_entries(&self) -> Vec<Value> {
        self.broker_queue
            .iter()
            .enumerate()
            .map(|(position, entry)| {
                let id = &entry.submission.id;
                let mut result = json!({"submissionId":id, "origin":self.submissions[id].origin,
                "class":entry.class,"position":position});
                if !entry.ttl_ms.is_null() {
                    result["ttlMs"] = entry.ttl_ms.clone();
                }
                result
            })
            .collect()
    }

    pub(super) fn expire_controls(&mut self) -> io::Result<()> {
        let now = Instant::now();
        let mut position = 0;
        while position < self.broker_queue.len() {
            if self.broker_queue[position]
                .expires_at
                .is_some_and(|at| at <= now)
            {
                if let Some(entry) = self.broker_queue.remove(position) {
                    let id = &entry.submission.id;
                    self.submission_event("queue.expired", id, json!({}))?;
                    self.submission_event("submission.expired", id, json!({}))?;
                }
            } else {
                position += 1;
            }
        }
        let expired: Vec<_> = self
            .interrupts
            .iter()
            .filter(|(_, pending)| pending.expires_at <= now)
            .map(|(id, _)| *id)
            .collect();
        for id in expired {
            if let Some(pending) = self.interrupts.remove(&id) {
                self.finish_interrupt(pending, Some("Codex turn/interrupt timed out"))?;
            }
        }
        Ok(())
    }

    pub(super) fn edit_queue(
        &mut self,
        method: &str,
        params: &Value,
    ) -> io::Result<protocol::Result<Value>> {
        let parsed = (|| {
            let id = protocol::string(&params["submissionId"], "params.submissionId")?;
            let principal = protocol::string(&params["principalRef"], "params.principalRef")?;
            let to = if method == "queue.jump" {
                Some(params["position"].as_f64().ok_or_else(|| {
                    Error::invalid("params.position", "invalid_type", "expected a number")
                })?)
            } else {
                None
            };
            Ok((id, principal, to))
        })();
        let (id, principal, to) = match parsed {
            Ok(parsed) => parsed,
            Err(error) => return Ok(Err(error)),
        };
        let operator = principal == "lance" || principal.starts_with("human:");
        let position = self
            .broker_queue
            .iter()
            .position(|entry| entry.submission.id == id);
        let owner = self
            .submissions
            .get(id)
            .is_some_and(|record| record.origin["principalRef"] == principal);
        let result = match (to, position) {
            (Some(_), None) => json!({"jumped":false,"reason":"not-broker-held"}),
            (Some(_), Some(_)) if !operator => json!({"jumped":false,"reason":"authority-denied"}),
            (Some(to), Some(from)) => {
                let to = (to as usize).min(self.broker_queue.len() - 1);
                if let Some(entry) = self.broker_queue.remove(from) {
                    self.broker_queue.insert(to, entry);
                    self.submission_event(
                        "queue.jumped",
                        id,
                        json!({"fromPosition":from,"toPosition":to,"principalRef":principal}),
                    )?;
                }
                json!({"jumped":true})
            }
            (None, _) if !owner && !operator && self.submissions.contains_key(id) => {
                json!({"cancelled":false,"reason":"authority-denied"})
            }
            (None, Some(position)) => {
                self.broker_queue.remove(position);
                self.submission_event("queue.cancelled", id, json!({"principalRef":principal}))?;
                self.submission_event(
                    "submission.cancelled",
                    id,
                    json!({"reason":"broker-cancelled"}),
                )?;
                json!({"cancelled":true})
            }
            (None, None) => json!({"cancelled":false,"reason":"not-broker-held"}),
        };
        Ok(Ok(result))
    }

    pub(super) fn withdraw(&mut self, selector: Withdraw<'_>) -> io::Result<Value> {
        let matches = |id: &str| {
            selector.key == "submissionId" && id == selector.id
                || selector.key == "envelopeId"
                    && self.submissions[id].origin["envelopeId"] == selector.id
        };
        if !self.submissions.keys().any(|id| matches(id)) {
            return Ok(json!({"outcome":"unknown"}));
        }
        let queued: Vec<_> = self
            .broker_queue
            .iter()
            .filter(|entry| matches(&entry.submission.id))
            .map(|entry| entry.submission.id.clone())
            .collect();
        let steering: Vec<_> = self
            .held_steers
            .iter()
            .filter(|entry| matches(&entry.id) && !entry.possibly_written)
            .map(|entry| entry.id.clone())
            .collect();
        let claude_pending = self.claude.as_mut().and_then(|driver| {
            driver
                .pending
                .as_ref()
                .filter(|pending| matches(&pending.id))
                .map(|pending| (pending.id.clone(), pending.written, pending.own))
        });
        let accepted = claude_pending
            .as_ref()
            .is_some_and(|(_, written, _)| *written)
            || self.state == State::TurnStart
                && self
                    .input_id
                    .as_ref()
                    .is_some_and(|id| self.submissions.contains_key(id) && matches(id))
            || self
                .steering
                .as_ref()
                .is_some_and(|entry| matches(&entry.submission.id))
            || self
                .held_steers
                .iter()
                .any(|entry| matches(&entry.id) && entry.possibly_written);
        if let Some((id, false, own)) = &claude_pending {
            self.claude
                .as_mut()
                .ok_or_else(crate::claude_turn::missing_driver)?
                .pending = None;
            if *own && self.state == State::TurnStart {
                self.state = State::Ready;
                self.deadline = None;
            }
            self.submission_event(
                "submission.withdrawn",
                id,
                json!({"reason":selector.reason}),
            )?;
        }
        for id in &queued {
            if let Some(position) = self.take_queued(id) {
                self.submission_event(
                    "queue.withdrawn",
                    id,
                    json!({"position":position,"reason":selector.reason}),
                )?;
                self.submission_event(
                    "submission.withdrawn",
                    id,
                    json!({"reason":selector.reason}),
                )?;
            }
        }
        for id in &steering {
            self.held_steers.retain(|entry| &entry.id != id);
            self.submission_event(
                "submission.withdrawn",
                id,
                json!({"reason":selector.reason}),
            )?;
        }
        Ok(
            if !queued.is_empty()
                || !steering.is_empty()
                || claude_pending.is_some_and(|(_, written, _)| !written)
            {
                json!({"outcome":"withdrawn"})
            } else {
                json!({"outcome":"not_held","state":if accepted {"accepted"} else {"terminal"}})
            },
        )
    }

    pub(super) fn take_queued(&mut self, id: &str) -> Option<usize> {
        let position = self
            .broker_queue
            .iter()
            .position(|entry| entry.submission.id == id)?;
        self.broker_queue.remove(position)?;
        Some(position)
    }
}
