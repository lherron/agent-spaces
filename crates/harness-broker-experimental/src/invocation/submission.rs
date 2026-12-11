//! Headless own turns and the Codex one-door steer path.
use std::{io, time::Duration};

use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    codex,
    events::Event,
    protocol::{self, DRIVER, Error},
};

use super::{Invocation, State, projection::admission};

pub(super) struct Submission {
    pub(super) id: String,
    pub(super) body: String,
    pub(super) output_schema: Option<Value>,
    pub(super) policy: String,
    pub(super) own_turn: bool,
    pub(super) possibly_written: bool,
}

impl Submission {
    fn parse(params: &Value, steer: bool) -> protocol::Result<Self> {
        protocol::object(params, "params")?;
        let body = protocol::string(&params["body"], "params.body")?;
        if body.trim().is_empty() {
            return Err(Error::invalid(
                "params.body",
                "invalid_value",
                "expected nonempty text",
            ));
        }
        protocol::object(&params["origin"], "params.origin")?;
        protocol::string(
            &params["origin"]["principalRef"],
            "params.origin.principalRef",
        )?;
        let id = match params.get("submissionId") {
            Some(id) => protocol::string(id, "params.submissionId")?.to_owned(),
            None => format!("input_{}", Uuid::new_v4()),
        };
        if id.is_empty() {
            return Err(Error::invalid(
                "params.submissionId",
                "invalid_value",
                "expected nonempty identity",
            ));
        }
        protocol::optional_bool(params, "freshContext", "params.freshContext")?;
        for key in ["scopeRef", "envelopeId"] {
            if let Some(field) = params["origin"].get(key) {
                protocol::string(field, &format!("params.origin.{key}"))?;
            }
        }
        let output_schema =
            protocol::output_schema(params.get("responseFormat"), "params.responseFormat")?;
        if steer && output_schema.is_some() {
            return Err(Error::unsupported("Only text response format is supported"));
        }
        let policy = match params.get("turnPolicy").map(Value::as_str) {
            None => "open",
            Some(Some(policy @ ("open" | "guarded"))) if !steer => policy,
            _ => {
                return Err(Error::invalid(
                    "params.turnPolicy",
                    "invalid_value",
                    "unsupported turn policy",
                ));
            }
        };
        Ok(Self {
            id,
            body: body.to_owned(),
            output_schema,
            policy: policy.to_owned(),
            own_turn: false,
            possibly_written: false,
        })
    }
}

pub(super) struct Admission {
    pub(super) origin: Value,
    fingerprint: Option<Value>,
    response: Value,
}

pub(super) struct PendingSteer {
    pub(super) submission: Submission,
    pub(super) rpc: u64,
    pub(super) turn_id: String,
}

impl Invocation {
    pub(super) fn register_initial_submission(&mut self, id: &str) -> io::Result<()> {
        let origin = json!({"principalRef":"legacy:invocation.input"});
        self.emit(admission(
            "admission.requested",
            json!({"submissionId":id,"class":"exclusive","origin":origin,"turnPolicy":"open"}),
        ))?;
        self.emit(admission(
            "admission.admitted",
            json!({"submissionId":id,"class":"exclusive"}),
        ))?;
        self.submissions.insert(
            id.to_owned(),
            Admission {
                origin,
                fingerprint: None,
                response: Value::Null,
            },
        );
        Ok(())
    }

    pub(crate) async fn admit(
        &mut self,
        method: &str,
        params: &Value,
    ) -> io::Result<protocol::Result<Value>> {
        let steer = method == "submission.steer";
        let class = match method {
            "submission.steer" => "steer",
            "submission.enqueue" => "queue",
            "submission.preempt" => "preempt",
            _ => "exclusive",
        };
        let queued = matches!(class, "queue" | "preempt");
        let ttl = match params.get("ttlMs") {
            None => None,
            Some(value) => match value.as_f64().filter(|ms| queued && *ms > 0.0) {
                Some(ms) => Some(Duration::from_secs_f64(
                    ms.min(f64::from(i32::MAX)) / 1000.0,
                )),
                None => {
                    return Ok(Err(Error::invalid(
                        "params.ttlMs",
                        "invalid_value",
                        "expected a positive queue lifetime in milliseconds",
                    )));
                }
            },
        };
        for key in protocol::object(params, "params")
            .into_iter()
            .flat_map(|obj| obj.keys())
        {
            let allowed = match key.as_str() {
                "invocationId" | "submissionId" | "body" | "origin" | "responseFormat"
                | "freshContext" => true,
                "turnPolicy" => !steer,
                "ttlMs" => queued,
                _ => false,
            };
            if !allowed {
                return Ok(Err(Error::invalid(
                    &format!("params.{key}"),
                    "unexpected_key",
                    "field is not accepted",
                )));
            }
        }
        let submission = match Submission::parse(params, steer) {
            Ok(submission) => submission,
            Err(error) => return Ok(Err(error)),
        };
        if self.dispatch.presented && submission.output_schema.is_some() {
            return Ok(Err(Error::unsupported(
                "UnsupportedCapability: finalResponse.jsonSchema",
            )));
        }
        let id = &submission.id;
        let origin = &params["origin"];
        let fingerprint = json!({
            "class":class, "body":submission.body, "origin":origin,
            "outputSchema":submission.output_schema, "turnPolicy":params["turnPolicy"],
            "ttlMs":params["ttlMs"], "freshContext":params["freshContext"]
        });
        if let Some(previous) = self.submissions.get(id) {
            return Ok(if previous.fingerprint.as_ref() == Some(&fingerprint) {
                Ok(previous.response.clone())
            } else {
                Err(Error::invalid(
                    "params.submissionId",
                    "submission_id_conflict",
                    "submissionId is already bound to a different request",
                ))
            });
        }
        if self.input_id.as_ref() == Some(id)
            || self
                .dispatch
                .initial_input
                .as_ref()
                .is_some_and(|input| &input.id == id)
        {
            return Ok(Err(Error::invalid(
                "params.submissionId",
                "submission_id_conflict",
                "submissionId identifies an earlier input",
            )));
        }
        let mut requested = json!({"submissionId":id,"class":class,"origin":origin});
        if !steer {
            requested["turnPolicy"] = json!(submission.policy);
        }
        if let Some(fresh) = params.get("freshContext") {
            requested["freshContext"] = fresh.clone();
        }
        self.emit(admission("admission.requested", requested).field("inputId", id.as_str()))?;

        let rejection = if params["freshContext"] == true {
            Some(("capability", "fresh-context-unsupported".into()))
        } else if self.dispatch.presented && matches!(class, "exclusive" | "preempt") {
            Some(("capability", format!("unsupported:{class}")))
        } else if (self.state == State::TurnStart || self.state == State::Active)
            && class == "exclusive"
        {
            Some(("state", "busy".into()))
        } else if !(matches!(self.state, State::Ready | State::Active | State::TurnStart)
            || (steer || self.dispatch.presented && queued) && self.state.wire() == "starting")
        {
            Some(("state", format!("invalid-state:{}", self.state.wire())))
        } else if class == "queue" && self.broker_queue.len() >= 64 {
            Some(("state", "queue_full".into()))
        } else {
            None
        };
        let response = if let Some((layer, reason)) = rejection {
            self.emit(
                admission(
                    "admission.rejected",
                    json!({"submissionId":id,"class":class,"layer":layer,"reason":reason}),
                )
                .field("inputId", id.as_str()),
            )?;
            self.submission_event("submission.rejected", id, json!({"reason":reason}))?;
            json!({"submissionId":id,"admission":"rejected","reason":reason})
        } else {
            self.emit(
                admission(
                    "admission.admitted",
                    json!({"submissionId":id,"class":class}),
                )
                .field("inputId", id.as_str()),
            )?;
            json!({"submissionId":id,"admission":"admitted"})
        };
        self.submissions.insert(
            id.clone(),
            Admission {
                origin: origin.clone(),
                fingerprint: Some(fingerprint),
                response: response.clone(),
            },
        );
        if response["admission"] == "admitted" {
            if steer {
                self.held_steers.push_back(submission);
            } else if queued {
                self.hold_submission(submission, class, ttl, &params["ttlMs"])?;
            } else {
                self.begin_submission(submission).await?;
            }
        }
        Ok(Ok(response))
    }

    pub(crate) async fn actuate_submissions(&mut self) -> io::Result<()> {
        self.expire_controls()?;
        self.actuate_preempt().await?;
        if self.state == State::Ready
            && !self.owns_provider_queue_slot()
            && !self.broker_queue.is_empty()
        {
            // The terminal can arrive before the interrupt reply. Keep the
            // preempt held until that reply can still reject its unwritten body.
            let awaiting_preempt = self
                .interrupts
                .values()
                .filter_map(|pending| pending.replacement())
                .any(|id| {
                    self.broker_queue
                        .iter()
                        .any(|entry| entry.submission.id == id)
                });
            if !awaiting_preempt && let Some(entry) = self.broker_queue.pop_front() {
                return self.begin_submission(entry.submission).await;
            }
            return Ok(());
        }
        self.actuate_steers().await
    }

    pub(super) fn submission_event(
        &mut self,
        kind: &'static str,
        id: &str,
        mut payload: Value,
    ) -> io::Result<()> {
        payload["submissionId"] = json!(id);
        self.emit(admission(kind, payload).field("inputId", id))
    }

    pub(super) fn cancel_held_submissions(&mut self) -> io::Result<()> {
        while let Some(entry) = self.broker_queue.pop_front() {
            let id = &entry.submission.id;
            self.submission_event("queue.cancelled", id, json!({"principalRef":"broker"}))?;
            self.submission_event("submission.cancelled", id, json!({"reason":"teardown"}))?;
        }
        self.cancel_steers()
    }

    pub(super) async fn begin_submission(&mut self, submission: Submission) -> io::Result<()> {
        self.turn_policy = submission.policy;
        self.start_turn(protocol::TurnInput {
            id: submission.id,
            text: submission.body,
            images: Vec::new(),
            output_schema: submission.output_schema,
        })
        .await
    }

    async fn actuate_steers(&mut self) -> io::Result<()> {
        if self.dispatch.claude {
            return self.actuate_claude_steers().await;
        }
        if self.steering.is_some() {
            return Ok(());
        }
        let Some(submission) = self.held_steers.front() else {
            return Ok(());
        };
        match self.state {
            State::Ready if !self.owns_provider_queue_slot() => {
                if let Some(submission) = self.held_steers.pop_front() {
                    self.begin_submission(submission).await?;
                }
                Ok(())
            }
            State::Active
                if self.observed_turn && self.turn_policy == "open" && !submission.own_turn =>
            {
                let (Some(turn_id), Some(thread_id)) = (
                    self.turn_id.clone(),
                    self.continuation
                        .as_ref()
                        .and_then(|value| value["key"].as_str()),
                ) else {
                    return self
                        .fail(
                            Error::new(-32005, "Codex turn or thread is absent during steer"),
                            json!({}),
                        )
                        .await;
                };
                let Some(submission) = self.held_steers.pop_front() else {
                    return Ok(());
                };
                let params = json!({
                    "threadId":thread_id,
                    "expectedTurnId":turn_id,"clientUserMessageId":submission.id,
                    "input":codex::input_parts(&submission.body, &self.dispatch.default_images)
                });
                let rpc = self.next_rpc();
                self.steering = Some(PendingSteer {
                    submission,
                    rpc,
                    turn_id,
                });
                self.write_native(json!({"id":rpc,"method":"turn/steer","params":params}))
                    .await
            }
            _ => Ok(()),
        }
    }

    async fn actuate_claude_steers(&mut self) -> io::Result<()> {
        let Some(driver) = &mut self.claude else {
            return Ok(());
        };
        if driver.pending.is_some() || driver.blocked() {
            return Ok(());
        }
        if self.state == State::Ready {
            if let Some(submission) = self.held_steers.pop_front() {
                return self.begin_submission(submission).await;
            }
        } else if self.state == State::Active
            && self.turn_policy == "open"
            && let Some(submission) = self.held_steers.pop_front()
        {
            driver.pending = Some(crate::claude::Pending {
                id: submission.id,
                prompt: submission.body.clone(),
                body: submission.body,
                own: false,
                written: false,
                structured: None,
            });
        }
        Ok(())
    }

    pub(super) fn steer_reply(&mut self, frame: &Value) -> io::Result<()> {
        if !self.dispatch.presented
            && self
                .steering
                .as_ref()
                .is_some_and(|steer| frame["result"]["turnId"] != steer.turn_id)
        {
            self.fallback_steer();
        }
        // A native user-message supplies actual landing evidence. An RPC
        // receipt alone does not associate a conversation item with the steer.
        Ok(())
    }

    pub(super) fn observe_steer(
        &mut self,
        method: &str,
        params: &Value,
        provenance: &Value,
    ) -> io::Result<bool> {
        let item = &params["item"];
        let matches = self.steering.as_ref().is_some_and(|steer| {
            method == "item/started"
                && item["type"] == "userMessage"
                && item["id"].is_string()
                && item["clientId"] == steer.submission.id
                && params["turnId"] == steer.turn_id
                && self
                    .continuation
                    .as_ref()
                    .is_some_and(|value| value["key"] == params["threadId"])
        });
        if !matches {
            return Ok(false);
        }
        let Some(steer) = self.steering.take() else {
            return Ok(false);
        };
        if self.dispatch.presented {
            self.record_presented_steer(&steer.submission.id, &steer.turn_id);
        } else if let Some(manifest) = self.turn_manifests.last_mut() {
            manifest["submissionIds"]
                .as_array_mut()
                .ok_or_else(|| io::Error::other("Missing submission IDs in Codex turn manifest"))?
                .push(json!(steer.submission.id));
        }
        let fields = |event: Event| {
            event
                .field("turnId", steer.turn_id.as_str())
                .field("inputId", steer.submission.id.as_str())
                .field("driver", json!({"kind":DRIVER,"rawType":method}))
                .field("provenance", provenance.clone())
        };
        self.emit(fields(Event::new(
            "user.message",
            json!({
                "role":"user","inputId":steer.submission.id,"content":steer.submission.body
            }),
        )))?;
        self.emit(fields(Event::new(
            "submission.absorbed",
            json!({
                "submissionId":steer.submission.id,"turnId":steer.turn_id
            }),
        )))?;
        Ok(true)
    }

    pub(super) fn fallback_steer(&mut self) {
        if let Some(mut steer) = self.steering.take() {
            steer.submission.own_turn = true;
            steer.submission.possibly_written = true;
            self.held_steers.push_front(steer.submission);
        }
    }

    fn cancel_steers(&mut self) -> io::Result<()> {
        if let Some(steer) = self.steering.take() {
            self.emit(cancellation(&steer.submission.id, true))?;
        }
        while let Some(steer) = self.held_steers.pop_front() {
            self.emit(cancellation(&steer.id, steer.possibly_written))?;
        }
        Ok(())
    }
}

pub(super) fn cancellation(id: &str, possibly_written: bool) -> Event {
    let evidence = if possibly_written {
        "possibly_written"
    } else {
        "not_written"
    };
    admission(
        "submission.cancelled",
        json!({"submissionId":id,"reason":"teardown","deliveryEvidence":evidence}),
    )
    .field("inputId", id)
}
