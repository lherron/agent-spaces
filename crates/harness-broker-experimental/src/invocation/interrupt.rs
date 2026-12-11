//! Native interrupt acknowledgement and the separate preempt delivery gate.
use std::io;

use serde_json::{Value, json};
use tokio::time::Instant;

use crate::{
    events::Event,
    protocol::{self, Error},
    unix::Client,
};

use super::{Invocation, State, projection::admission};

enum InterruptTarget {
    Controller(Client, Value),
    Preempt(String),
}

pub(super) struct PendingInterrupt {
    target: InterruptTarget,
    turn: String,
    pub(super) expires_at: Instant,
}

impl PendingInterrupt {
    pub(super) fn replacement(&self) -> Option<&str> {
        match &self.target {
            InterruptTarget::Preempt(id) => Some(id),
            InterruptTarget::Controller(..) => None,
        }
    }

    fn payload(&self) -> Value {
        let mut payload = json!({"turnId":self.turn});
        if let InterruptTarget::Preempt(id) = &self.target {
            payload["submissionId"] = json!(id);
        }
        payload
    }
}

impl Invocation {
    pub(crate) async fn interrupt(
        &mut self,
        client: Client,
        id: Value,
        params: &Value,
    ) -> io::Result<()> {
        let scope = match params["scope"].as_str() {
            Some(scope @ ("turn" | "invocation")) => scope,
            _ => {
                return self.output.reply(
                    client,
                    id,
                    Err(Error::invalid(
                        "params.scope",
                        "invalid_value",
                        "expected turn or invocation",
                    )),
                );
            }
        };
        if let Some(reason) = params.get("reason")
            && let Err(error) = protocol::string(reason, "params.reason")
        {
            return self.output.reply(client, id, Err(error));
        }
        if params
            .get("graceMs")
            .is_some_and(|value| !value.is_number())
        {
            return self.output.reply(
                client,
                id,
                Err(Error::invalid(
                    "params.graceMs",
                    "invalid_type",
                    "expected a number",
                )),
            );
        }
        if self.state.terminal() {
            return self.output.reply(
                client,
                id,
                Ok(json!({"accepted":false,"effect":"no_active_turn",
                "reason":format!("Invocation is {}", self.state.wire())})),
            );
        }
        let turn = self.turn_id.clone().filter(|_| self.state == State::Active);
        let refusal = if scope == "invocation" {
            Some((
                "unsupported",
                Some("Codex invocation-scope interrupt is unsupported"),
            ))
        } else if turn.is_none() {
            Some(("no_active_turn", None))
        } else {
            None
        };
        if let Some((effect, reason)) = refusal {
            let mut payload = json!({});
            if let Some(turn) = turn {
                payload["turnId"] = json!(turn);
            }
            self.emit(admission("interrupt.requested", payload.clone()))?;
            payload["reason"] = json!(reason.unwrap_or(effect));
            self.emit(admission("interrupt.failed", payload))?;
            let mut response = json!({"accepted":false,"effect":effect});
            if let Some(reason) = reason {
                response["reason"] = json!(reason);
            }
            return self.output.reply(client, id, Ok(response));
        }
        if let Some(turn) = turn {
            self.send_interrupt(InterruptTarget::Controller(client, id), turn)
                .await?;
        }
        Ok(())
    }

    pub(super) async fn actuate_preempt(&mut self) -> io::Result<()> {
        let Some(entry) = self.broker_queue.front_mut() else {
            return Ok(());
        };
        let Some(turn) = entry.interrupt_turn.take() else {
            return Ok(());
        };
        if self.state == State::Active
            && self.turn_id.as_ref() == Some(&turn)
            && self.preempt_interrupt_turn.as_ref() != Some(&turn)
        {
            let id = entry.submission.id.clone();
            self.preempt_interrupt_turn = Some(turn.clone());
            self.send_interrupt(InterruptTarget::Preempt(id), turn)
                .await?;
        }
        Ok(())
    }

    async fn send_interrupt(&mut self, target: InterruptTarget, turn: String) -> io::Result<()> {
        let pending = PendingInterrupt {
            target,
            turn,
            expires_at: Instant::now() + self.dispatch.turn_timeout,
        };
        self.emit(admission("interrupt.requested", pending.payload()))?;
        if let Some(driver) = &mut self.claude {
            let result = driver.host.interrupt().await;
            return match result {
                Ok(()) => {
                    let rpc = self.next_rpc();
                    self.interrupts.insert(rpc, pending);
                    Ok(())
                }
                Err(error) => self.finish_interrupt(pending, Some(&error.to_string())),
            };
        }
        let Some(thread) = self
            .continuation
            .as_ref()
            .and_then(|value| value["key"].as_str())
        else {
            return self.finish_interrupt(pending, Some("Codex thread is absent during interrupt"));
        };
        let params = json!({"threadId":thread,"turnId":pending.turn});
        let rpc = self.next_rpc();
        match self
            .send_native(json!({"id":rpc,"method":"turn/interrupt","params":params}))
            .await
        {
            Ok(()) => {
                self.interrupts.insert(rpc, pending);
            }
            Err(error) => self.finish_interrupt(pending, Some(&error.to_string()))?,
        }
        Ok(())
    }

    pub(super) fn finish_interrupt(
        &mut self,
        pending: PendingInterrupt,
        reason: Option<&str>,
    ) -> io::Result<()> {
        let mut payload = pending.payload();
        if let Some(reason) = reason {
            payload["reason"] = json!(reason);
            self.emit(admission("interrupt.failed", payload))?;
        } else {
            self.emit(admission("interrupt.landed", payload))?;
        }
        match pending.target {
            InterruptTarget::Controller(client, id) => self.output.reply(
                client,
                id,
                match reason {
                    Some(reason) => Err(Error::new(-32005, reason)),
                    None => Ok(json!({"accepted":true,"effect":"turn_interrupted"})),
                },
            ),
            InterruptTarget::Preempt(id) => {
                if let Some(reason) = reason {
                    if self.preempt_interrupt_turn.as_ref() == Some(&pending.turn) {
                        self.preempt_interrupt_turn = None;
                    }
                    // Expiry, withdrawal or cancellation may have settled this request
                    // while the native interrupt was in flight.
                    if self.take_queued(&id).is_some() {
                        self.emit(
                            Event::new(
                                "input.rejected",
                                json!({
                                    "inputId":id,"reason":reason,"deliveryEvidence":"not_written"
                                }),
                            )
                            .field("inputId", id.as_str()),
                        )?;
                        self.submission_event(
                            "submission.rejected",
                            &id,
                            json!({"reason":reason}),
                        )?;
                    }
                }
                Ok(())
            }
        }
    }

    pub(super) fn close_interrupts(&mut self) -> io::Result<()> {
        for (_, pending) in std::mem::take(&mut self.interrupts) {
            self.finish_interrupt(pending, Some("Codex invocation ended during interrupt"))?;
        }
        Ok(())
    }
}
