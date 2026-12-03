//! The supported subset of harness-broker/0.2. Unsupported dispatch features
//! are rejected before opening a transcript or starting a child.
use std::{collections::BTreeMap, path::Path, time::Duration};

use serde_json::{Value, json};
use uuid::Uuid;

pub const CLAUDE: &str = "claude-code-hrcpty";
pub const CLAUDE_TMUX: &str = "claude-code-tmux";
pub const DRIVER: &str = "codex-app-server";
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
pub const PROTOCOL: &str = "harness-broker/0.2";
const SPEC: &str = "params.startRequest.spec";
const PROCESS: &str = "params.startRequest.spec.process";
const INPUT: &str = "params.startRequest.initialInput";

pub struct Error {
    pub code: i32,
    pub message: String,
    pub data: Option<Value>,
}

impl Error {
    pub fn new(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }

    pub fn invalid(path: &str, code: &str, message: &str) -> Self {
        Self {
            code: -32602,
            message: "Invalid params".into(),
            data: Some(json!({"issues": [{"path": path, "code": code, "message": message}]})),
        }
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new(-32003, message)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

pub fn capabilities(durable: bool) -> Value {
    let mut capabilities = json!({
        "admission": {"classes": []},
        "bracketMintingMode": "delivery-acknowledged",
        "queue": {"cancelHarnessLocal": false},
        "preempt": {"mode": null},
        "steer": {"landingEvidence": null},
        "interrupt": {"landingEvidence": null},
        "input": {"user": true, "steer": false, "appendContext": false,
            "localImages": true, "fileRefs": false, "queue": false, "busyPolicies": ["reject"]},
        "turns": {"concurrency": "single", "interrupt": "unsupported"},
        "continuation": {"supported": true, "provider": "codex", "keyKind": "thread"},
        "events": {"assistantDeltas": true, "toolCalls": true, "usage": true, "diagnostics": true},
        "control": {"stop": false, "dispose": true, "snapshot": true},
        "finalResponse": {"jsonSchema": true, "perTurn": true, "strict": true, "parsedResult": false},
        "lifecycle": {"runtimeRetention": [], "harnessRecovery": [], "turnRetry": [],
            "generationFencing": false, "permissionCancellation": false}
    });
    if durable {
        capabilities["admission"]["classes"] = json!(["steer", "queue", "exclusive", "preempt"]);
        capabilities["input"]["queue"] = json!(true);
        capabilities["turns"]["interrupt"] = json!("protocol");
        capabilities["interrupt"]["landingEvidence"] = json!("ack");
        capabilities["preempt"]["mode"] = json!("atomic");
        capabilities["input"]["steer"] = json!(true);
        capabilities["steer"]["landingEvidence"] = json!("transcript");
        capabilities["control"]["stop"] = json!(true);
        capabilities["lifecycle"]["runtimeRetention"] = json!(["keep-alive"]);
        capabilities["lifecycle"]["harnessRecovery"] = json!(["none"]);
        capabilities["lifecycle"]["turnRetry"] = json!(["none"]);
    }
    capabilities
}

pub fn claude_capabilities() -> Value {
    let mut caps = capabilities(true);
    caps["bracketMintingMode"] = json!("harness-evidence");
    caps["input"]["steer"] = json!(false);
    caps["input"]["localImages"] = json!(false);
    caps["input"]
        .as_object_mut()
        .expect("input capabilities")
        .remove("busyPolicies");
    caps["turns"]["interrupt"] = json!("process");
    caps["interrupt"]["landingEvidence"] = json!("transcript");
    caps["preempt"]["mode"] = json!("quiescence");
    caps["continuation"] = json!({"supported":true,"provider":"anthropic","keyKind":"session"});
    caps["finalResponse"]["strict"] = json!(false);
    caps["events"]["assistantDeltas"] = json!(false);
    caps["control"]
        .as_object_mut()
        .expect("control capabilities")
        .remove("snapshot");
    caps["control"]["attach"] = json!(true);
    caps["control"]["driverAttachExistingSurface"] = json!(false);
    caps
}

pub fn release_info() -> std::result::Result<Option<Value>, serde_json::Error> {
    option_env!("RUST_BROKER_RELEASE_INFO")
        .map(serde_json::from_str)
        .transpose()
}

pub fn hello(params: &Value, durable: bool) -> Result<Value> {
    object(params, "params")?;
    object(&params["clientInfo"], "params.clientInfo")?;
    string(&params["clientInfo"]["name"], "params.clientInfo.name")?;
    optional_string(
        &params["clientInfo"],
        "version",
        "params.clientInfo.version",
    )?;
    let versions = strings(&params["protocolVersions"], "params.protocolVersions")?;
    for (index, version) in versions.iter().enumerate() {
        if version != PROTOCOL && version != "harness-broker/0.3" {
            return Err(Error::invalid(
                &format!("params.protocolVersions.{index}"),
                "unsupported_broker_protocol",
                &format!("unsupported broker protocol version: {version}"),
            ));
        }
    }
    if let Some(caps) = params.get("capabilities") {
        object(caps, "params.capabilities")?;
        optional_bool(
            caps,
            "permissionRequests",
            "params.capabilities.permissionRequests",
        )?;
        optional_bool(caps, "eventAcks", "params.capabilities.eventAcks")?;
    }
    if !versions.iter().any(|version| version == PROTOCOL) {
        return Err(Error::unsupported(
            "No supported protocol version in request",
        ));
    }
    let mut reply = json!({
        "brokerInfo": {"name": "harness-broker", "version": VERSION},
        "protocolVersion": PROTOCOL,
        "capabilities": {"multiInvocation": false, "transports": ["stdio-jsonrpc-ndjson"],
            "eventNotifications": true, "brokerToClientRequests": false},
        "drivers": [{
            "kind": DRIVER, "version": VERSION, "available": true, "capabilities": capabilities(durable),
            "evidenceAuthority": {
                "invocation-lifecycle": "broker", "harness-lifecycle": "broker",
                "continuation": "native", "input-admission": "broker",
                "submission-disposition": "broker", "turn-bracket": "native",
                "turn-supervision": "broker", "conversation": "native", "tool": "native",
                "usage": "native", "permission": "native", "diagnostic": "native",
                "terminal-surface": "broker", "provider-artifact": "broker"
            }
        }]
    });
    if durable {
        let mut authority = reply["drivers"][0]["evidenceAuthority"].clone();
        for family in [
            "harness-lifecycle",
            "continuation",
            "turn-bracket",
            "permission",
            "diagnostic",
        ] {
            authority[family] = json!("hook");
        }
        authority["submission-disposition"] = json!("native");
        let drivers = reply["drivers"].as_array_mut().expect("driver inventory");
        for kind in [CLAUDE, CLAUDE_TMUX] {
            drivers.push(json!({
                "kind":kind,"version":"0.1.0","available":true,
                "capabilities":claude_capabilities(),"evidenceAuthority":authority
            }));
        }
        reply["capabilities"]["transports"] =
            json!(["stdio-jsonrpc-ndjson", "unix-jsonrpc-ndjson"]);
        reply["capabilities"]["attachReplay"] = json!(true);
    }
    if let Some(info) = release_info().map_err(|error| {
        Error::new(
            -32603,
            format!("Invalid embedded release identity: {error}"),
        )
    })? {
        reply["release"] = json!({"releaseId":info["releaseId"],"sourceCommit":info["sourceCommit"],"builtAt":info["builtAt"]});
    }
    Ok(reply)
}

#[derive(Clone)]
pub enum Terminal {
    Tmux(Value),
    Hrcpty(String),
}

pub struct Dispatch {
    pub presented: bool,
    pub claude: bool,
    pub resume_session: Option<String>,
    pub terminal: Option<Terminal>,
    pub invocation_id: String,
    pub correlation: Option<Value>,
    pub command: String,
    pub args: Vec<String>,
    pub cwd: String,
    pub env: BTreeMap<String, String>,
    pub path_prepend: Vec<String>,
    pub artifact_dir: Option<String>,
    pub startup_timeout: Duration,
    pub turn_timeout: Duration,
    pub stop_grace: Duration,
    pub driver: Value,
    pub launch: Option<Value>,
    pub resume_thread_id: Option<String>,
    pub default_images: Vec<String>,
    pub initial_input: Option<TurnInput>,
    pub policy: Option<Value>,
}

pub struct TurnInput {
    pub id: String,
    pub text: String,
    pub images: Vec<String>,
    pub output_schema: Option<Value>,
}

impl Dispatch {
    pub fn parse(params: &Value, durable: bool) -> Result<Self> {
        object(params, "params")?;
        let start = &params["startRequest"];
        object(start, "params.startRequest")?;
        let spec = &start["spec"];
        object(spec, SPEC)?;
        literal(
            &spec["specVersion"],
            &format!("{SPEC}.specVersion"),
            "harness-broker.invocation/v1",
        )?;
        let driver = &spec["driver"];
        object(driver, &format!("{SPEC}.driver"))?;
        let kind = string(&driver["kind"], &format!("{SPEC}.driver.kind"))?;
        let harness = &spec["harness"];
        object(harness, &format!("{SPEC}.harness"))?;
        string(&harness["frontend"], &format!("{SPEC}.harness.frontend"))?;
        string(&harness["provider"], &format!("{SPEC}.harness.provider"))?;
        literal(&harness["driver"], &format!("{SPEC}.harness.driver"), kind)?;
        let claude = matches!(kind, CLAUDE | CLAUDE_TMUX) && durable;
        if kind != DRIVER && !claude {
            return Err(Error::new(-32009, format!("Driver unavailable: {kind}")));
        }

        for (key, code, destination) in [
            ("runtime", "stale_runtime_overlay", "runtime"),
            (
                "lifecyclePolicy",
                "stale_lifecycle_overlay",
                "lifecyclePolicy",
            ),
        ] {
            if start.get(key).is_some() {
                return Err(Error::invalid(
                    &format!("params.startRequest.{key}"),
                    code,
                    &format!(
                        "startRequest.{key} is not accepted; put {destination} on the InvocationDispatchRequest envelope"
                    ),
                ));
            }
        }
        let policy = params.get("lifecyclePolicy");
        if policy.is_some_and(|policy| {
            !durable
                || policy["schemaVersion"] != "harness-broker.lifecycle-policy/v1"
                || !policy["policyId"].is_string()
                || !policy["policyHash"].is_string()
                || policy["retention"] != json!({"mode":"keep-alive"})
                || policy["harnessRecovery"] != json!({"mode":"none"})
                || policy["turnRetry"] != json!({"mode":"none"})
        }) {
            return Err(Error::new(
                -32012,
                "Lifecycle policy overlays are unsupported",
            ));
        }
        let presented =
            driver["presentation"] == "codex-tui" && driver["transport"] == "websocket-unix";
        let terminal = terminal(params.get("runtime"), presented || claude, durable)?;
        if kind == CLAUDE && !matches!(terminal, None | Some(Terminal::Hrcpty(_))) {
            return Err(Error::unsupported("Claude requires an HRC hrcpty lease"));
        }
        if kind == CLAUDE_TMUX
            && terminal.as_ref().is_some_and(|terminal| {
                !matches!(terminal, Terminal::Tmux(lease) if lease["allowedOps"]["capture"] == true)
            })
        {
            return Err(Error::unsupported("Claude tmux requires an HRC tmux pane lease with capture"));
        }
        for key in ["launch", "sdk", "agent"] {
            if spec.get(key).is_some() && !(claude && key == "launch") {
                return Err(Error::unsupported(format!(
                    "Unsupported invocation spec field: {key}"
                )));
            }
        }
        if let Some(labels) = spec.get("labels") {
            string_record(labels, &format!("{SPEC}.labels"))?;
        }

        let interaction = &spec["interaction"];
        object(interaction, &format!("{SPEC}.interaction"))?;
        let mode = string(&interaction["mode"], &format!("{SPEC}.interaction.mode"))?;
        if mode
            != if presented || claude {
                "interactive"
            } else {
                "headless"
            }
        {
            return Err(Error::unsupported(
                "Driver transport and interaction mode disagree",
            ));
        }
        literal(
            &interaction["turnConcurrency"],
            &format!("{SPEC}.interaction.turnConcurrency"),
            "single",
        )?;
        if !matches!(interaction["inputQueue"].as_str(), Some("none" | "fifo")) {
            return Err(Error::invalid(
                &format!("{SPEC}.interaction.inputQueue"),
                "invalid_literal",
                "expected none or fifo",
            ));
        }
        let mut resume_session = None;
        let mut resume_thread_id = None;
        if claude {
            literal(
                &harness["frontend"],
                &format!("{SPEC}.harness.frontend"),
                "claude-code",
            )?;
            literal(
                &harness["provider"],
                &format!("{SPEC}.harness.provider"),
                "anthropic",
            )?;
            literal(
                &driver["terminalHost"],
                &format!("{SPEC}.driver.terminalHost"),
                if kind == CLAUDE_TMUX {
                    "tmux"
                } else {
                    "hrcpty"
                },
            )?;
            if let Some(continuation) = spec.get("continuation") {
                let path = format!("{SPEC}.continuation");
                object(continuation, &path)?;
                literal(
                    &continuation["provider"],
                    &format!("{path}.provider"),
                    "anthropic",
                )?;
                literal(&continuation["kind"], &format!("{path}.kind"), "session")?;
                resume_session =
                    Some(nonempty(&continuation["key"], &format!("{path}.key"))?.to_owned());
            }
        } else {
            validate_driver(driver, presented)?;
            resume_thread_id = codex_resume_thread_id(spec, driver)?;
        }
        let default_images = driver
            .get("defaultImageAttachments")
            .map(|value| strings(value, &format!("{SPEC}.driver.defaultImageAttachments")))
            .transpose()?
            .unwrap_or_default();

        let process = &spec["process"];
        object(process, PROCESS)?;
        if process.get("execution").is_some() && process["execution"] != "child" {
            return Err(Error::unsupported(
                "Only child harness processes are supported",
            ));
        }
        if process.get("env").is_some() {
            return Err(Error::invalid(
                &format!("{PROCESS}.env"),
                "unexpected_key",
                "use lockedEnv",
            ));
        }
        object(
            &process["harnessTransport"],
            &format!("{PROCESS}.harnessTransport"),
        )?;
        let transport = string(
            &process["harnessTransport"]["kind"],
            &format!("{PROCESS}.harnessTransport.kind"),
        )?;
        if transport != if claude { "pty" } else { "jsonrpc-stdio" } {
            return Err(Error::unsupported(format!(
                "Unsupported harness transport: {transport}"
            )));
        }
        let command = nonempty(&process["command"], &format!("{PROCESS}.command"))?.to_owned();
        let args = strings(&process["args"], &format!("{PROCESS}.args"))?;
        let cwd = nonempty(&process["cwd"], &format!("{PROCESS}.cwd"))?.to_owned();
        let mut env = env_channel(
            process.get("lockedEnv"),
            "lockedEnv",
            &format!("{PROCESS}.lockedEnv"),
        )?;
        let dispatch_env = env_channel(
            params.get("dispatchEnv"),
            "dispatchEnv",
            "params.dispatchEnv",
        )?;
        if let Some(key) = dispatch_env.keys().find(|key| env.contains_key(*key)) {
            return Err(Error::invalid(
                &format!("params.dispatchEnv.{key}"),
                "dispatch_env_shadow",
                "dispatchEnv must not shadow lockedEnv",
            ));
        }
        let artifact_dir = dispatch_env
            .get("HARNESS_BROKER_ARTIFACT_DIR")
            .filter(|dir| !dir.is_empty())
            .cloned();
        env.extend(dispatch_env);

        let path_prepend = process
            .get("pathPrepend")
            .map(|paths| strings(paths, &format!("{PROCESS}.pathPrepend")))
            .transpose()?
            .unwrap_or_default();
        let mut seen = std::collections::HashSet::new();
        for (index, path) in path_prepend.iter().enumerate() {
            if !Path::new(path).is_absolute() || path.contains([':', '\0']) || !seen.insert(path) {
                return Err(Error::invalid(
                    &format!("{PROCESS}.pathPrepend.{index}"),
                    "invalid_path_prepend",
                    "expected a unique absolute PATH entry",
                ));
            }
        }
        let limits = process.get("limits");
        if let Some(limits) = limits {
            let limits = object(limits, &format!("{PROCESS}.limits"))?;
            if limits.keys().any(|key| {
                !matches!(key.as_str(), "startupTimeoutMs" | "turnTimeoutMs")
                    && !(durable && key == "stopGraceMs")
            }) {
                return Err(Error::unsupported("Unsupported process resource limit"));
            }
        }
        let startup_timeout = duration(limits, "startupTimeoutMs", 60_000)?;
        let turn_timeout = duration(limits, "turnTimeoutMs", 120_000)?;
        let stop_grace = duration(limits, "stopGraceMs", 5_000)?;
        let invocation_id = optional_string(spec, "invocationId", &format!("{SPEC}.invocationId"))?
            .unwrap_or_else(|| format!("inv_{}", Uuid::new_v4()));
        let correlation = spec
            .get("correlation")
            .map(|value| {
                string_record(value, &format!("{SPEC}.correlation"))?;
                Ok(value.clone())
            })
            .transpose()?;
        let initial_input = start
            .get("initialInput")
            .map(|input| initial_input(input, &default_images))
            .transpose()?;

        if claude
            && initial_input
                .as_ref()
                .is_some_and(|input| !input.images.is_empty())
        {
            return Err(Error::unsupported(
                "UnsupportedCapability: input.localImages",
            ));
        }
        if (presented || claude)
            && initial_input
                .as_ref()
                .is_some_and(|input| input.output_schema.is_some())
        {
            return Err(Error::unsupported(
                "UnsupportedCapability: finalResponse.jsonSchema",
            ));
        }
        Ok(Self {
            presented,
            claude,
            resume_session,
            terminal,
            invocation_id,
            correlation,
            command,
            args,
            cwd,
            env,
            path_prepend,
            artifact_dir,
            startup_timeout,
            turn_timeout,
            stop_grace,
            driver: driver.clone(),
            launch: spec.get("launch").cloned(),
            resume_thread_id,
            default_images,
            initial_input,
            policy: policy.cloned(),
        })
    }

    pub fn driver_kind(&self) -> &str {
        self.driver["kind"].as_str().expect("validated driver kind")
    }
}

/// Compilation validates the unleased spec. Start additionally requires the
/// lease supplied by the durable host.
fn terminal(runtime: Option<&Value>, presented: bool, durable: bool) -> Result<Option<Terminal>> {
    let Some(runtime) = runtime else {
        return Ok(None);
    };
    let fields = object(runtime, "params.runtime")?;
    if fields.is_empty() || runtime == &json!({"terminalSurfaceRequired": presented}) {
        return Ok(None);
    }
    if !presented
        || !durable
        || fields
            .keys()
            .any(|key| !matches!(key.as_str(), "terminalSurface" | "terminalSurfaceRequired"))
        || runtime
            .get("terminalSurfaceRequired")
            .is_some_and(|value| !value.is_boolean())
    {
        return Err(Error::unsupported("Unsupported runtime allocation"));
    }
    let lease = &runtime["terminalSurface"];
    let socket = lease["socketPath"]
        .as_str()
        .filter(|path| Path::new(path).is_absolute() && !path.contains('\0'));
    let ops = &lease["allowedOps"];
    if let Some(socket) = socket
        && lease["ownership"] == "hrc"
        && ["inspect", "sendInput", "sendInterrupt"]
            .iter()
            .all(|key| ops[key] == true)
    {
        match lease["kind"].as_str() {
            Some("hrcpty") if presented && ops["capture"] == true && ops["spawn"] == true => {
                return Ok(Some(Terminal::Hrcpty(socket.into())));
            }
            Some("tmux-pane")
                if [("sessionId", '$'), ("windowId", '@'), ("paneId", '%')]
                    .into_iter()
                    .all(|(key, prefix)| {
                        lease[key]
                            .as_str()
                            .and_then(|id| id.strip_prefix(prefix))
                            .is_some_and(|digits| {
                                !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
                            })
                    }) =>
            {
                return Ok(Some(Terminal::Tmux(lease.clone())));
            }
            _ => {}
        }
    }
    Err(Error::unsupported("Invalid or missing HRC terminal lease"))
}

pub fn invocation_capabilities(durable: bool, presented: bool) -> Value {
    let mut caps = capabilities(durable);
    if presented {
        caps["admission"]["classes"] = json!(["steer", "queue"]);
        caps["bracketMintingMode"] = json!("observed");
        caps["preempt"]["mode"] = Value::Null;
        caps["finalResponse"]["jsonSchema"] = json!(false);
        caps["input"]["steer"] = json!(false);
        caps["input"]["busyPolicies"] = json!(["reject", "queue", "steer"]);
        caps["control"]
            .as_object_mut()
            .map(|control| control.remove("snapshot"));
    }
    caps
}

fn validate_driver(driver: &Value, presented: bool) -> Result<()> {
    let path = format!("{SPEC}.driver");
    for key in ["model", "modelReasoningEffort", "developerInstructions"] {
        optional_string(driver, key, &format!("{path}.{key}"))?;
    }
    if let Some(fallback) = driver.get("resumeFallback")
        && !matches!(fallback.as_str(), Some("start-fresh" | "fail"))
    {
        return Err(Error::invalid(
            &format!("{path}.resumeFallback"),
            "invalid_literal",
            "expected start-fresh or fail",
        ));
    }
    if let Some(approval) = driver.get("approvalPolicy") {
        string(approval, &format!("{path}.approvalPolicy"))?;
        if approval != "never" {
            return Err(Error::unsupported("Only approvalPolicy=never is supported"));
        }
    }
    if let Some(sandbox) = driver.get("sandboxMode")
        && !matches!(
            sandbox.as_str(),
            Some("read-only" | "workspace-write" | "danger-full-access")
        )
    {
        return Err(Error::invalid(
            &format!("{path}.sandboxMode"),
            "invalid_literal",
            "unknown Codex sandbox mode",
        ));
    }
    if let Some(policy) = driver.get("permissionPolicy") {
        object(policy, &format!("{path}.permissionPolicy"))?;
        if policy != &json!({"mode": "deny"}) {
            return Err(Error::unsupported(
                "Only the deny permission policy is supported",
            ));
        }
    }
    if !presented
        && (driver
            .get("presentation")
            .is_some_and(|presentation| presentation != "none")
            || driver
                .get("transport")
                .is_some_and(|transport| transport != "jsonrpc-stdio"))
    {
        return Err(Error::unsupported(
            "Codex presentation and non-stdio transport are unsupported",
        ));
    }
    Ok(())
}

fn codex_resume_thread_id(spec: &Value, driver: &Value) -> Result<Option<String>> {
    let explicit = optional_string(
        driver,
        "resumeThreadId",
        &format!("{SPEC}.driver.resumeThreadId"),
    )?;
    let continuation = spec
        .get("continuation")
        .map(|continuation| {
            let path = format!("{SPEC}.continuation");
            object(continuation, &path)?;
            let provider = string(&continuation["provider"], &format!("{path}.provider"))?;
            let key = string(&continuation["key"], &format!("{path}.key"))?;
            optional_string(continuation, "kind", &format!("{path}.kind"))?;
            Ok((provider == "codex").then(|| key.to_owned()))
        })
        .transpose()?
        .flatten();
    // The explicit field wins even when empty. The broker key itself is a
    // native thread id, already extracted from the carried continuation by ASP.
    Ok(explicit.or(continuation).filter(|id| !id.is_empty()))
}

pub fn output_schema(format: Option<&Value>, path: &str) -> Result<Option<Value>> {
    let Some(format) = format else {
        return Ok(None);
    };
    object(format, path)?;
    match format["kind"].as_str() {
        Some("text") if format.get("schema").is_none() => Ok(None),
        Some("json_schema") => {
            object(&format["schema"], &format!("{path}.schema"))?;
            Ok(Some(format["schema"].clone()))
        }
        _ => Err(Error::invalid(
            path,
            "invalid_value",
            "expected a text or JSON Schema response format",
        )),
    }
}

fn initial_input(input: &Value, default_images: &[String]) -> Result<TurnInput> {
    object(input, INPUT)?;
    if let Some(metadata) = input.get("metadata") {
        string_record(metadata, &format!("{INPUT}.metadata"))?;
    }
    if !matches!(input.get("kind"), None | Some(Value::String(_))) {
        return Err(Error::invalid(
            &format!("{INPUT}.kind"),
            "invalid_type",
            "expected a string",
        ));
    }
    if input.get("kind").is_some_and(|value| value != "user") {
        return Err(Error::unsupported("Only initial user input is supported"));
    }
    let output_schema = output_schema(
        input.get("responseFormat"),
        &format!("{INPUT}.responseFormat"),
    )?;
    let content = input["content"].as_array().ok_or_else(|| {
        Error::invalid(
            &format!("{INPUT}.content"),
            "required",
            "input content must be an array",
        )
    })?;
    let mut text = Vec::new();
    let mut images = Vec::new();
    for (index, part) in content.iter().enumerate() {
        let path = format!("{INPUT}.content.{index}");
        object(part, &path)?;
        let kind = string(&part["type"], &format!("{path}.type"))?;
        match kind {
            "text" => text.push(string(&part["text"], &format!("{path}.text"))?),
            "local_image" => {
                images.push(string(&part["path"], &format!("{path}.path"))?.to_owned())
            }
            _ => {
                return Err(Error::unsupported(format!(
                    "Unsupported initial input type: {kind}"
                )));
            }
        }
    }
    let text = text.join("\n");
    if text.is_empty() && images.is_empty() && default_images.is_empty() {
        return Err(Error::new(-32004, "Initial text is empty"));
    }
    let id = optional_string(input, "inputId", &format!("{INPUT}.inputId"))?
        .unwrap_or_else(|| format!("input_{}", Uuid::new_v4()));
    Ok(TurnInput {
        id,
        text,
        images,
        output_schema,
    })
}

fn duration(limits: Option<&Value>, key: &str, default: u64) -> Result<Duration> {
    let Some(value) = limits.and_then(|limits| limits.get(key)) else {
        return Ok(Duration::from_millis(default));
    };
    value
        .as_u64()
        .filter(|ms| *ms > 0 && *ms <= u64::from(u32::MAX))
        .map(Duration::from_millis)
        .ok_or_else(|| {
            Error::invalid(
                &format!("{PROCESS}.limits.{key}"),
                "invalid_type",
                "expected a positive timeout in milliseconds",
            )
        })
}

pub fn object<'a>(value: &'a Value, path: &str) -> Result<&'a serde_json::Map<String, Value>> {
    value
        .as_object()
        .ok_or_else(|| Error::invalid(path, "invalid_type", "expected an object"))
}

pub fn string<'a>(value: &'a Value, path: &str) -> Result<&'a str> {
    value
        .as_str()
        .ok_or_else(|| Error::invalid(path, "invalid_type", "expected a string"))
}

fn string_record(value: &Value, path: &str) -> Result<()> {
    for (key, field) in object(value, path)? {
        string(field, &format!("{path}.{key}"))?;
    }
    Ok(())
}

fn nonempty<'a>(value: &'a Value, path: &str) -> Result<&'a str> {
    let result = string(value, path)?;
    if result.is_empty() || result.contains('\0') {
        return Err(Error::invalid(
            path,
            "invalid_value",
            "expected a nonempty string without NUL",
        ));
    }
    Ok(result)
}

fn strings(value: &Value, path: &str) -> Result<Vec<String>> {
    value
        .as_array()
        .ok_or_else(|| Error::invalid(path, "invalid_type", "expected an array"))?
        .iter()
        .enumerate()
        .map(|(index, element)| string(element, &format!("{path}.{index}")).map(str::to_owned))
        .collect()
}

fn literal(value: &Value, path: &str, expected: &str) -> Result<()> {
    if value == expected {
        Ok(())
    } else {
        Err(Error::invalid(
            path,
            "invalid_literal",
            &format!("expected {expected}"),
        ))
    }
}

fn optional_string(value: &Value, key: &str, path: &str) -> Result<Option<String>> {
    value
        .get(key)
        .map(|value| string(value, path).map(str::to_owned))
        .transpose()
}

pub fn optional_bool(value: &Value, key: &str, path: &str) -> Result<()> {
    if value.get(key).is_some_and(|value| !value.is_boolean()) {
        return Err(Error::invalid(path, "invalid_type", "expected a boolean"));
    }
    Ok(())
}

pub fn ambient(key: &str) -> bool {
    matches!(
        key,
        "HOME"
            | "PATH"
            | "SHELL"
            | "TMPDIR"
            | "TEMP"
            | "TMP"
            | "USER"
            | "USERNAME"
            | "TERM"
            | "LANG"
            | "TZ"
    ) || key.starts_with("LC_")
}

fn env_channel(
    value: Option<&Value>,
    channel: &str,
    path: &str,
) -> Result<BTreeMap<String, String>> {
    let Some(value) = value else {
        return Ok(BTreeMap::new());
    };
    object(value, path)?
        .iter()
        .map(|(key, value)| {
            let path = format!("{path}.{key}");
            if !key
                .as_bytes()
                .first()
                .is_some_and(|byte| byte.is_ascii_alphabetic() || *byte == b'_')
                || !key
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            {
                return Err(Error::invalid(
                    &path,
                    "invalid_env_key",
                    &format!("{channel} key must match /^[A-Za-z_][A-Za-z0-9_]*$/"),
                ));
            }
            if ambient(key) {
                return Err(Error::invalid(
                    &path,
                    "ambient_env_key",
                    &format!("{channel} key conflicts with ambient env"),
                ));
            }
            if matches!(
                key.as_str(),
                "OPENAI_API_KEY"
                    | "ANTHROPIC_API_KEY"
                    | "AWS_ACCESS_KEY_ID"
                    | "AWS_SECRET_ACCESS_KEY"
            ) || key.ends_with("_TOKEN")
                || key.ends_with("_PASSWORD")
            {
                return Err(Error::invalid(
                    &path,
                    "credential_env_key",
                    &format!("{channel} key conflicts with credential env"),
                ));
            }
            if matches!(
                key.as_str(),
                "SSH_AUTH_SOCK"
                    | "HTTP_PROXY"
                    | "HTTPS_PROXY"
                    | "ALL_PROXY"
                    | "NO_PROXY"
                    | "http_proxy"
                    | "https_proxy"
                    | "all_proxy"
                    | "no_proxy"
            ) || ["NODE_", "npm_", "NPM_", "XDG_"]
                .iter()
                .any(|prefix| key.starts_with(prefix))
            {
                return Err(Error::invalid(
                    &path,
                    "reserved_env_key",
                    &format!("{channel} key is reserved"),
                ));
            }
            Ok((key.clone(), env_value(value, &path)?))
        })
        .collect()
}

fn env_value(value: &Value, path: &str) -> Result<String> {
    let value = string(value, path)?;
    if value.contains('\0') {
        return Err(Error::invalid(
            path,
            "invalid_value",
            "environment values cannot contain NUL",
        ));
    }
    Ok(value.into())
}
