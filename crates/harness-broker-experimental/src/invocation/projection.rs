use std::{io, os::unix::process::ExitStatusExt, process::ExitStatus};

use chrono::{SecondsFormat, Utc};
use serde_json::{Map, Value, json};

use crate::{
    events::Event,
    protocol::{self, Error, VERSION},
};

use super::{Invocation, State};

impl Invocation {
    pub(crate) fn current_seq(&self) -> u64 {
        self.seq
    }

    pub(crate) fn status(&self) -> Value {
        let mut status = self.snapshot();
        status["process"]["pid"] = json!(self.pid);
        status
    }

    pub(crate) fn probe(&self) -> Value {
        json!({"invocationId":self.id(),"seat":self.seat(),"brokerHeldDepth":self.broker_queue.len()})
    }

    pub(super) fn record_policy(&mut self) -> io::Result<()> {
        if let Some(policy) = &self.dispatch.policy {
            self.emit(Event::new("lifecycle.policy.accepted", json!({
                "policyId":policy["policyId"], "policyHash":policy["policyHash"],
                "retentionMode":"keep-alive", "harnessRecoveryMode":"none", "turnRetryMode":"none"
            })))?;
        }
        Ok(())
    }

    pub(crate) fn replay(&self, params: &Value) -> protocol::Result<Value> {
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

    pub(crate) fn ack(&mut self, params: &Value) -> protocol::Result<Value> {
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

    pub(super) fn emit(&mut self, event: Event) -> io::Result<()> {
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

    pub(crate) fn turn_manifest(&self, params: &Value) -> protocol::Result<Value> {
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

    pub(super) fn capabilities(&self) -> Value {
        if self.dispatch.claude {
            let mut caps = protocol::claude_capabilities();
            caps["input"]["busyPolicies"] = json!(["reject", "queue", "steer"]);
            caps
        } else {
            protocol::invocation_capabilities(self.ledger.is_some(), self.dispatch.presented)
        }
    }

    pub(crate) fn snapshot(&self) -> Value {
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

fn sequence(params: &Value, key: &str) -> protocol::Result<u64> {
    params[key].as_u64().ok_or_else(|| {
        Error::invalid(
            &format!("params.{key}"),
            "invalid_type",
            "expected a nonnegative sequence",
        )
    })
}

pub(super) fn admission(kind: &'static str, payload: Value) -> Event {
    Event::new(kind, payload).field(
        "provenance",
        broker_provenance("harness-broker-admission", "1"),
    )
}

pub(super) fn broker_provenance(name: &str, version: &str) -> Value {
    json!({"sourceKind": "broker", "normalizer": {"name": name, "version": version}})
}

pub(super) fn exit_fields(status: ExitStatus) -> Map<String, Value> {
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

pub(super) fn timestamp() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}
