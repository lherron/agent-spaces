//! The harness-broker start request pieces both recipes share
//! (broker-invocation.ts): the spec header and process block, lockedEnv
//! (`composeAgentLocalEnv`), correlation, process limits, the permission
//! policy, and the drivers' names.
use super::plan::{Launch, Plan};
use super::scope::locked_asp_project;
use super::{Fwd, codex, fwd, s};
use crate::json::J;
use crate::reads::jspath::{basename, join};

/// An env in insertion order.
pub(super) type EnvPairs = Vec<(String, String)>;

/// An env as its JSON object, in order.
pub(super) fn env_json(env: &EnvPairs) -> J {
    J::Obj(env.iter().map(|(k, v)| (k.clone(), J::str(v))).collect())
}

/// The request's `continuation.hrc.key`.
pub(super) fn continuation_key(req: &J) -> Option<&str> {
    s(req
        .get("continuation")
        .and_then(|c| c.get("hrc"))
        .and_then(|h| h.get("key")))
}

/// The caller's note for the conversation this start resumes (T-18565).
pub(super) fn session_note(req: &J) -> Option<&str> {
    continuation_key(req)?;
    s(req
        .get("materialization")
        .and_then(|m| m.get("sessionNote")))
    .filter(|note| !note.is_empty())
}

/// Every broker driver reads the note from `launch.sessionNote`.
pub(super) fn with_session_note(mut start_request: J, req: &J) -> J {
    if let Some(note) = session_note(req)
        && let Some(mut spec) = start_request.get("spec").cloned()
    {
        let mut launch = spec.get("launch").cloned().unwrap_or(J::Obj(vec![]));
        launch.set("sessionNote", J::str(note));
        spec.set("launch", launch);
        start_request.set("spec", spec);
    }
    start_request
}

/// The spec's leading keys: its version, the invocation id, and the task label.
pub(super) fn spec_header(req: &J) -> Result<J, Fwd> {
    let material = req
        .get("materialization")
        .ok_or_else(|| super::fwd(crate::reason!("invalid_params")))?;
    let mut spec = J::obj([("specVersion", J::str("harness-broker.invocation/v1"))]);
    if let Some(inv) = req.get("identity").and_then(|i| i.get("invocationId")) {
        spec.set("invocationId", inv.clone());
    }
    if let Some(t) = s(material.get("taskContext").and_then(|t| t.get("taskId"))) {
        spec.set("labels", J::obj([("task", J::str(t))]));
    }
    Ok(spec)
}

/// The process block through its harness transport; the caller adds limits.
pub(super) fn process_spec(
    command: &str,
    args: &[String],
    cwd: &str,
    locked: &EnvPairs,
    path_prepend: &[String],
    transport: &str,
) -> J {
    let mut process = J::obj([
        ("command", J::str(command)),
        ("args", J::Arr(args.iter().map(J::str).collect())),
        ("cwd", J::str(cwd)),
        ("lockedEnv", env_json(locked)),
    ]);
    if !path_prepend.is_empty() {
        process.set(
            "pathPrepend",
            J::Arr(path_prepend.iter().map(J::str).collect()),
        );
    }
    process.set("harnessTransport", J::obj([("kind", J::str(transport))]));
    process
}

/// `brokerCorrelation(req)`.
pub(super) fn broker_correlation(req: &J) -> Result<J, Fwd> {
    let correlation = req
        .get("correlation")
        .ok_or_else(|| super::fwd(crate::reason!("invalid_params")))?;
    let mut out = J::Obj(vec![]);
    for k in [
        "requestId",
        "hostSessionId",
        "operationId",
        "runtimeId",
        "runId",
        "invocationId",
        "inputId",
        "traceId",
        "scopeRef",
        "laneRef",
    ] {
        if let Some(v) = correlation.get(k) {
            out.set(k, v.clone());
        }
    }
    Ok(out)
}

/// Same stable per-agent home used by Bun's preparePathFilter.
pub(super) fn path_filter_scope(plan: &Plan) -> String {
    let project_id = match plan.launch {
        Launch::Antigravity { ref seat_key, .. } => {
            return super::antigravity::runtime_home::artifact_scope(&plan.asp_home, seat_key);
        }
        Launch::Muse { ref seat_key, .. } => {
            return super::muse::runtime_home::artifact_scope(&plan.asp_home, seat_key);
        }
        Launch::Codex { .. } => plan.handle.project_id.as_deref().unwrap_or_default(),
        Launch::Claude { .. } => plan
            .identity
            .get("projectId")
            .and_then(J::as_str)
            .unwrap_or_default(),
    };
    codex::runtime_home::home_path(&plan.asp_home, project_id, &plan.agent_name)
}

/// `composeAgentLocalEnv`'s lockedEnv: the adapter env, the agentchat env,
/// the caller's placement.lockedEnv, ASP_HOME, then the tool runtime env.
pub(super) fn locked_env(plan: &Plan, adapter_env: EnvPairs, tool_env: EnvPairs) -> EnvPairs {
    let mut locked = adapter_env;
    locked.push(("AGENTCHAT_ID".into(), basename(&plan.agent_root)));
    if let Some(project) = locked_asp_project(&plan.handle, plan.project_root.as_deref()) {
        locked.push(("ASP_PROJECT".into(), project));
    }
    let mut set = |k: String, v: String| match locked.iter_mut().find(|(e, _)| *e == k) {
        Some(slot) => slot.1 = v,
        None => locked.push((k, v)),
    };
    let caller = plan.req.get("placement").and_then(|p| p.get("lockedEnv"));
    for (k, v) in caller.map(J::js_entries).unwrap_or_default() {
        if let J::Str(v) = v {
            set(k.to_owned(), v.clone());
        }
    }
    set("ASP_HOME".into(), plan.asp_home.clone());
    for (k, v) in tool_env {
        set(k, v);
    }
    if cfg!(unix) && super::path_filter::needed(plan) {
        let zdotdir = join(&[&path_filter_scope(plan), "zdotdir"]);
        if matches!(plan.launch, Launch::Claude { .. }) {
            set(
                "CLAUDE_ENV_FILE".into(),
                join(&[&zdotdir, "claude-env.zsh"]),
            );
        }
        set("ZDOTDIR".into(), zdotdir);
    }
    locked
}

/// The broker's default process limits (broker-invocation.ts).
pub(super) fn default_limits() -> J {
    J::obj([
        ("startupTimeoutMs", J::Num(60_000.0)),
        ("turnTimeoutMs", J::Num(900_000.0)),
        ("stopGraceMs", J::Num(5_000.0)),
    ])
}

/// `toProcessLimits(resourceLimits)`, or `undefined` without them.
pub(super) fn process_limits(policy: &J) -> Option<J> {
    let limits = policy.get("resourceLimits")?;
    let mut l = J::Obj(vec![]);
    for k in [
        "startupTimeoutMs",
        "turnTimeoutMs",
        "stopGraceMs",
        "maxEventBytes",
    ] {
        if let Some(v) = limits.get(k) {
            l.set(k, v.clone());
        }
    }
    Some(l)
}

/// `toBrokerPermissionPolicy(hrcPolicy.permissionPolicy ?? { mode: 'deny', audit: true })`.
pub(super) fn broker_permission_policy(policy: &J) -> Result<J, Fwd> {
    let Some(p) = policy.get("permissionPolicy") else {
        return Ok(J::obj([("mode", J::str("deny"))]));
    };
    match p.get("mode").and_then(J::as_str) {
        Some("ask-client") => {
            let mut out = J::obj([("mode", J::str("ask-client"))]);
            for k in ["timeoutMs", "defaultDecision"] {
                if let Some(v) = p.get(k) {
                    out.set(k, v.clone());
                }
            }
            Ok(out)
        }
        Some(mode) => Ok(J::obj([("mode", J::str(mode))])),
        None => Err(fwd(crate::reason!("permission_policy_shape"))),
    }
}

/// The claude-code recipe's driver: claude-code-tmux, or claude-code-hrcpty
/// for claude-hrcpty (compile-hrcpty-broker-plan.ts).
pub(super) fn claude_driver(hrcpty: bool) -> &'static str {
    if hrcpty {
        "claude-code-hrcpty"
    } else {
        "claude-code-tmux"
    }
}

pub(super) fn terminal_host(hrcpty: bool) -> &'static str {
    if hrcpty { "hrcpty" } else { "tmux" }
}

pub(super) fn set_initial_input(
    plan: &Plan,
    start_request: &mut J,
    items: Vec<J>,
    response_format: Option<&J>,
) -> Result<(), Fwd> {
    if !items.is_empty() {
        let content = J::Arr(items);
        let identity = plan
            .req
            .get("identity")
            .ok_or_else(|| super::fwd(crate::reason!("invalid_params")))?;
        let input_id = match identity.get("initialInputId") {
            Some(id) => id.clone(),
            None => {
                // deriveInitialInputId: {idSalt, generation, content}.
                let mut material = J::Obj(vec![]);
                if let Some(salt) = plan
                    .params
                    .get("compileContext")
                    .and_then(|c| c.get("idSalt"))
                {
                    material.set("idSalt", salt.clone());
                }
                if let Some(g) = identity.get("generation") {
                    material.set("generation", g.clone());
                }
                material.set("content", content.clone());
                J::str(format!(
                    "input_{}",
                    &super::util::hash(&material, true)[..32]
                ))
            }
        };
        let mut input = J::obj([
            ("inputId", input_id),
            ("kind", J::str("user")),
            ("content", content),
        ]);
        // T-03779: a per-turn response format rides on the initial turn only
        // when there is one; a format alone never synthesizes an input.
        if let Some(format) = response_format {
            input.set("responseFormat", format.clone());
        }
        start_request.set("initialInput", input);
    }
    Ok(())
}

/// Size of the compiled argv as serialized by hrc-pty's Windows command_line.
/// Every argument is quoted. Backslashes double before a quote (including
/// the closing quote), and a literal quote takes one extra escape.
#[cfg(windows)]
pub(super) fn windows_launch_refusal(command: &str, args: &[String]) -> Option<J> {
    const LIMIT: usize = 32_767;
    let mut length = 1; // terminating UTF-16 NUL
    for (i, arg) in std::iter::once(command)
        .chain(args.iter().map(String::as_str))
        .enumerate()
    {
        length += usize::from(i != 0) + 2;
        let mut slashes = 0;
        for ch in arg.chars() {
            length += ch.len_utf16();
            if ch == '"' {
                length += slashes + 1;
            }
            slashes = if ch == '\\' { slashes + 1 } else { 0 };
        }
        length += slashes;
    }
    if length <= LIMIT {
        return None;
    }
    let diagnostic = J::obj([
        ("level", J::str("error")),
        ("code", J::str("incompatible")),
        (
            "message",
            J::str(format!(
                "Windows command line requires {length} UTF-16 code units including the terminator, exceeding the limit of {LIMIT}. Shorten the initial message or launch arguments."
            )),
        ),
        ("plane", J::str("asp-compiler")),
    ]);
    Some(J::obj([
        (
            "schemaVersion",
            J::str("aspc-compile-harness-invocation-response/v2"),
        ),
        ("ok", J::Bool(false)),
        ("diagnostics", J::Arr(vec![diagnostic])),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_note_joins_the_launch_only_when_a_conversation_resumes() {
        let json = |text: &str| crate::json::parse(text.as_bytes()).unwrap();
        let start = json(r#"{"spec":{"launch":{"systemPromptFile":"/p"}}}"#);
        let resumed = json(
            r#"{"materialization":{"sessionNote":"181 ran"},"continuation":{"hrc":{"key":"k"}}}"#,
        );
        assert_eq!(
            with_session_note(start.clone(), &resumed),
            json(r#"{"spec":{"launch":{"systemPromptFile":"/p","sessionNote":"181 ran"}}}"#)
        );
        let fresh = json(r#"{"materialization":{"sessionNote":"181 ran"}}"#);
        assert_eq!(with_session_note(start.clone(), &fresh), start);
    }
}
