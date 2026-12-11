use std::io::{self, BufRead};

use serde_json::{Value, json};
use tokio::{
    signal::unix::{SignalKind, signal},
    sync::mpsc,
};

use crate::{
    invocation::{Input, Invocation, queue::Withdraw},
    protocol::{self, Dispatch, Error},
    unix::{self, Client, ClientInput, Output, STDIO},
};

pub(super) async fn serve(options: Option<unix::Options>) -> io::Result<()> {
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let (tx, mut rx) = mpsc::channel(64);
    let mut broker = Broker::default();
    let listener = if let Some(options) = &options {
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
    let observer = options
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
        result = broker.run(&mut rx, options.as_ref()) => result,
    };
    if let Some(invocation) = &mut broker.invocation {
        invocation.shutdown().await?;
    }
    result
}

#[derive(Default)]
struct Broker {
    invocation: Option<Invocation>,
    output: Output,
    controller_id: Option<String>,
}

impl Broker {
    async fn run(
        &mut self,
        input: &mut mpsc::Receiver<ClientInput>,
        options: Option<&unix::Options>,
    ) -> io::Result<()> {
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
                    self.request(client, &line, options).await?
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

    async fn request(
        &mut self,
        client: Client,
        line: &str,
        options: Option<&unix::Options>,
    ) -> io::Result<()> {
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
        let durable = options.is_some();
        if self.output.is_observer(client) {
            let result = match method {
                "broker.hello" => protocol::hello(params, durable),
                "broker.health" => Ok(self.health()),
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
            "broker.health" if durable => Ok(self.health()),
            "broker.attach" => match options {
                Some(options) => self.attach(client, params, options)?,
                None => Err(Error::new(-32601, "Method not found")),
            },
            "invocation.start" => match Dispatch::parse(params, durable) {
                Ok(dispatch) if self.invocation.is_none() => {
                    let ledger = options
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
                            return invocation.begin().await;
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
            "submission.withdraw" if durable => match Withdraw::parse(params) {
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

    fn health(&self) -> Value {
        json!({"status":"ok","activeInvocations":
            usize::from(self.invocation.as_ref().is_some_and(|inv| !inv.is_terminal()))})
    }

    fn attach(
        &mut self,
        client: Client,
        params: &Value,
        options: &unix::Options,
    ) -> io::Result<protocol::Result<Value>> {
        let invocation = self.invocation.as_ref();
        let denied = || {
            Error::new(
                -32014,
                "Attach rejected: identity, token or invocation mismatch",
            )
        };
        let Some(invocation) = invocation.filter(|invocation| {
            params["invocationId"] == invocation.id()
                && options.matches(params)
                && ["startRequestHash", "selectedProfileHash"]
                    .iter()
                    .all(|key| {
                        params[*key].is_string()
                            && invocation
                                .correlation()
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
                .is_none_or(|seq| seq > invocation.current_seq())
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
            "invocationId":invocation.id(),"activeControllerInstanceId":controller,
            "currentSeq":invocation.current_seq(),"retentionFloorSeq":0,"snapshot":invocation.snapshot()
        })))
    }

    fn control_invocation<'a>(
        invocation: &'a mut Option<Invocation>,
        params: &Value,
    ) -> protocol::Result<&'a mut Invocation> {
        let id = protocol::string(&params["invocationId"], "params.invocationId")?;
        invocation
            .as_mut()
            .filter(|inv| inv.id() == id)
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
            "invocation.status" => Ok(Ok(invocation.status())),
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
            "seat.probe" => Ok(Ok(invocation.probe())),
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
            .filter(|invocation| invocation.id() == id)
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
        invocation.dispose()
    }
}
