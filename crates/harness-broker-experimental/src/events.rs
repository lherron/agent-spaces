//! Normalization of native notifications used by a headless command turn.
use serde_json::{Map, Value, json};

pub struct Event {
    pub kind: &'static str,
    pub payload: Value,
    pub extra: Map<String, Value>,
}

impl Event {
    pub fn new(kind: &'static str, payload: Value) -> Self {
        Self {
            kind,
            payload,
            extra: Map::new(),
        }
    }

    pub fn optional_field(self, key: &str, value: Option<&str>) -> Self {
        match value {
            Some(value) => self.field(key, value),
            None => self,
        }
    }

    pub fn field(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.extra.insert(key.into(), value.into());
        self
    }
}

#[derive(Default)]
pub struct Normalizer {
    pub model: Option<Value>,
    pub context: Option<Value>,
    assistant_completion: Option<Event>,
}

impl Normalizer {
    pub fn begin_turn(&mut self) {
        self.assistant_completion = None;
    }

    pub fn notifications(
        &mut self,
        method: &str,
        params: &Value,
        provenance: &Value,
    ) -> Vec<Event> {
        let mut events = Vec::new();
        let mapped = match method {
            "item/started" | "item/completed" => item_event(method, params),
            "item/agentMessage/delta" => delta(params, "assistant.message.delta", "messageId"),
            "item/commandExecution/outputDelta" => delta(params, "tool.call.delta", "toolCallId"),
            "thread/tokenUsage/updated" => self.usage(params),
            "model/rerouted" => {
                if let Some(model) = params["toModel"].as_str() {
                    self.model = Some(json!({"id": model, "source": "provider-response"}));
                }
                None
            }
            "turn/completed" => terminal(params),
            _ => None,
        };
        if let Some(event) = mapped {
            let terminal = event.kind.starts_with("turn.");
            // The provider may finish a commentary message before its next
            // tool call. Only a turn terminal confirms the last message.
            if (terminal || event.kind.starts_with("assistant.") || event.kind.starts_with("tool."))
                && let Some(mut previous) = self.assistant_completion.take()
            {
                previous.payload["final"] = json!(terminal);
                events.push(previous);
            }
            let event = event.field("provenance", provenance.clone()).field(
                "driver",
                json!({"kind": crate::protocol::DRIVER, "rawType": method}),
            );
            if event.kind == "assistant.message.completed" {
                self.assistant_completion = Some(event);
            } else {
                events.push(event);
            }
        }
        events
    }

    fn usage(&mut self, params: &Value) -> Option<Event> {
        let usage = params
            .get("usage")
            .or_else(|| params.get("tokenUsage"))
            .or_else(|| params.get("token_usage"))?;
        let mut payload = json!({"usage": usage});
        if let Some(model) = &self.model {
            payload["model"] = model.clone();
        }
        if let (Some(used), Some(window)) = (
            usage["last"]["totalTokens"].as_u64(),
            usage["modelContextWindow"]
                .as_u64()
                .filter(|window| *window > 0),
        ) {
            let context = json!({"usedTokens": used, "windowTokens": window});
            self.context = Some(context.clone());
            payload["context"] = context;
        }
        Some(Event::new("usage.updated", payload))
    }
}

pub fn turn_id(params: &Value) -> Option<&str> {
    params["turnId"]
        .as_str()
        .or_else(|| params["turn"]["id"].as_str())
}

pub fn native_id(params: &Value) -> Option<&str> {
    params["item"]["id"]
        .as_str()
        .or_else(|| params["itemId"].as_str())
        .or_else(|| params["id"].as_str())
        .or_else(|| turn_id(params))
        .or_else(|| params["thread"]["id"].as_str())
        .or_else(|| params["threadId"].as_str())
}

fn terminal(params: &Value) -> Option<Event> {
    let turn_id = turn_id(params)?;
    let status = params["status"]
        .as_str()
        .or_else(|| params["turn"]["status"].as_str())?;
    let kind = match status {
        "completed" => "turn.completed",
        "failed" => "turn.failed",
        "interrupted" => "turn.interrupted",
        _ => return None,
    };
    let output = params["finalOutput"]
        .as_str()
        .or_else(|| params["turn"]["finalOutput"].as_str());
    let mut payload = json!({"turnId": turn_id, "status": status});
    if let Some(output) = output {
        payload["finalOutput"] = json!(output);
    }
    if status == "failed" {
        payload["message"] = json!(
            params["turn"]["error"]["message"]
                .as_str()
                .or(output.filter(|output| !output.trim().is_empty()))
                .unwrap_or("Codex turn failed")
        );
    }
    Some(Event::new(kind, payload).field("turnId", turn_id))
}

fn delta(params: &Value, kind: &'static str, key: &str) -> Option<Event> {
    let text = params["text"]
        .as_str()
        .or_else(|| params["delta"].as_str())?;
    let item_id = params["id"]
        .as_str()
        .or_else(|| params["itemId"].as_str())?;
    Some(
        Event::new(kind, json!({(key): item_id, "text": text}))
            .field("turnId", turn_id(params)?)
            .field("itemId", item_id),
    )
}

fn item_event(method: &str, params: &Value) -> Option<Event> {
    let item = &params["item"];
    let item_id = item["id"].as_str()?;
    let kind = item["type"].as_str()?;
    let turn_id = turn_id(params)?;
    let started = method == "item/started";
    let event = match (kind, started) {
        ("agentMessage", true) => {
            Event::new("assistant.message.started", json!({"messageId": item_id}))
        }
        ("agentMessage", false) => {
            let content = match item["content"].as_array() {
                Some(parts) => parts
                    .iter()
                    .filter_map(|part| {
                        if part["type"] != "text" {
                            return None;
                        }
                        Some(json!({"type": "text", "text": part["text"].as_str()?}))
                    })
                    .collect(),
                None => vec![json!({"type": "text", "text": item["text"].as_str()?})],
            };
            Event::new(
                "assistant.message.completed",
                json!({"messageId": item_id, "content": content, "final": false}),
            )
        }
        ("commandExecution", true) => {
            let command = item["command"].as_str()?;
            let mut input = json!({"command": command});
            copy_string(&mut input, "cwd", item, "cwd");
            tool_started(item_id, "command", Some(&input))
        }
        ("commandExecution", false) => completed_command(item_id, item),
        ("reasoning", false) => {
            let summary = item["summary"]
                .as_array()?
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n");
            if summary.is_empty() {
                return None;
            }
            let truncated = summary.chars().count() > 500;
            let summary: String = summary.chars().take(500).collect();
            Event::new(
                "diagnostic",
                json!({"level": "debug", "source": "driver", "kind": "reasoning",
                "message": "Codex reasoning summary captured", "data": {"summary": summary, "truncated": truncated}}),
            )
        }
        _ => return None,
    };
    Some(event.field("turnId", turn_id).field("itemId", item_id))
}

fn completed_command(item_id: &str, item: &Value) -> Event {
    let mut payload = json!({"toolCallId": item_id, "name": "command"});
    if item["exitCode"].as_i64().is_none() && item["status"] != "completed" {
        payload["message"] = json!("Codex command terminated without a result");
        payload["code"] = json!("command_execution_failed");
        return Event::new("tool.call.failed", payload);
    }
    let mut result = json!({});
    copy_string(&mut result, "output", item, "aggregatedOutput");
    if let Some(code) = item["exitCode"].as_i64() {
        result["exitCode"] = json!(code);
    }
    payload["result"] = result;
    payload["isError"] = json!(false);
    if let Some(duration) = item["durationMs"].as_u64() {
        payload["durationMs"] = json!(duration);
    }
    Event::new("tool.call.completed", payload)
}

fn copy_string(target: &mut Value, key: &str, source: &Value, field: &str) {
    if let Some(value) = source[field].as_str() {
        target[key] = json!(value);
    }
}

pub fn tool_started(id: &str, name: &str, input: Option<&Value>) -> Event {
    let mut payload = json!({"toolCallId":id,"name":name});
    if let Some(input) = input {
        payload["input"] = input.clone();
        if name != "apply_patch"
            && !input["codeMode"].is_string()
            && let Some(command) = input["cmd"].as_str().or_else(|| input["command"].as_str())
        {
            let display = crate::display_command::strip(command);
            let executable = if name == "command" {
                command
            } else {
                display.as_deref().unwrap_or(command)
            };
            let executable = executable.split_whitespace().next().unwrap_or(name);
            let description = input["description"]
                .as_str()
                .filter(|text| !text.trim().is_empty());
            let summary = description
                .map(|text| text.split_whitespace().collect::<Vec<_>>().join(" "))
                .unwrap_or_else(|| format!("Running {executable}..."));
            payload["summary"] = json!(summary);
            if let Some(display) = display {
                payload["displayCommand"] = json!(display);
            }
        }
    }
    Event::new("tool.call.started", payload)
}
