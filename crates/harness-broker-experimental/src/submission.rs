//! Headless own turns and the Codex one-door steer path.
use std::io;

use serde_json::{Value, json};
use uuid::Uuid;

use crate::{DRIVER, Error, Event, Invocation, State, admission, codex, protocol};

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
        if params["freshContext"] == true {
            return Err(Error::unsupported(
                "Fresh context requires a new invocation",
            ));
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

pub(super) struct PendingSteer {
    pub(super) submission: Submission,
    pub(super) rpc: u64,
    pub(super) turn_id: String,
}

impl Invocation {
    pub(super) async fn admit(
        &mut self,
        method: &str,
        params: &Value,
    ) -> io::Result<protocol::Result<Value>> {
        let steer = method == "submission.steer";
        let class = if steer { "steer" } else { "exclusive" };
        let submission = match Submission::parse(params, steer) {
            Ok(submission) => submission,
            Err(error) => return Ok(Err(error)),
        };
        let id = &submission.id;
        if let Some((old_class, old_params, response)) = self.submissions.get(id) {
            return Ok(if old_class == class && old_params == params {
                Ok(response.clone())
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
        if self.state.terminal() || (!steer && self.state != State::Ready) {
            return Ok(Err(Error::new(
                -32002,
                format!("Cannot admit {class} in state {}", self.state.wire()),
            )));
        }
        let response = json!({"submissionId":id,"admission":"admitted"});
        self.emit(admission("admission.requested", json!({
            "submissionId":id,"class":class,"origin":params["origin"],"turnPolicy":submission.policy
        })).field("inputId", id.as_str()))?;
        self.emit(
            admission(
                "admission.admitted",
                json!({"submissionId":id,"class":class}),
            )
            .field("inputId", id.as_str()),
        )?;
        self.submissions.insert(
            id.clone(),
            (class.to_owned(), params.clone(), response.clone()),
        );
        if steer {
            self.held_steers.push_back(submission);
        } else {
            self.begin_submission(submission).await?;
        }
        Ok(Ok(response))
    }

    async fn begin_submission(&mut self, submission: Submission) -> io::Result<()> {
        self.turn_policy = submission.policy;
        self.start_turn(protocol::TurnInput {
            id: submission.id,
            text: submission.body,
            images: Vec::new(),
            output_schema: submission.output_schema,
        })
        .await
    }

    pub(super) async fn actuate_steers(&mut self) -> io::Result<()> {
        if self.steering.is_some() {
            return Ok(());
        }
        let Some(submission) = self.held_steers.front() else {
            return Ok(());
        };
        match self.state {
            State::Ready => {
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
                let rpc = self.next_steer_rpc;
                self.next_steer_rpc += 1;
                let params = json!({
                    "threadId":thread_id,
                    "expectedTurnId":turn_id,"clientUserMessageId":submission.id,
                    "input":codex::input_parts(&submission.body, &self.dispatch.default_images)
                });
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

    pub(super) fn steer_reply(&mut self, frame: &Value) -> io::Result<()> {
        if self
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
    ) -> io::Result<()> {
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
            return Ok(());
        }
        let Some(steer) = self.steering.take() else {
            return Ok(());
        };
        if let Some(manifest) = self.turn_manifests.last_mut() {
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
        )))
    }

    pub(super) fn fallback_steer(&mut self) {
        if let Some(mut steer) = self.steering.take() {
            steer.submission.own_turn = true;
            steer.submission.possibly_written = true;
            self.held_steers.push_front(steer.submission);
        }
    }

    pub(super) fn cancel_submission(&mut self, id: &str, possibly_written: bool) -> io::Result<()> {
        let evidence = if possibly_written {
            "possibly_written"
        } else {
            "not_written"
        };
        self.emit(
            admission(
                "submission.cancelled",
                json!({
                    "submissionId":id,"reason":"teardown","deliveryEvidence":evidence
                }),
            )
            .field("inputId", id),
        )
    }

    pub(super) fn cancel_steers(&mut self) -> io::Result<()> {
        if let Some(steer) = self.steering.take() {
            self.cancel_submission(&steer.submission.id, true)?;
        }
        while let Some(steer) = self.held_steers.pop_front() {
            self.cancel_submission(&steer.id, steer.possibly_written)?;
        }
        Ok(())
    }
}
