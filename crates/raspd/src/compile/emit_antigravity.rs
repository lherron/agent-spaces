//! Emit the Antigravity CLI's PTY or ACP launch and bind it to the selected release.
use super::antigravity::{ACP_DRIVER, DRIVER, FRONTEND, HOOK_BIN_DIR};
use super::broker_spec::{
    EnvPairs, broker_correlation, continuation_key, locked_env, process_limits, process_spec,
    set_initial_input, spec_header,
};
use super::finalize::finalize;
use super::plan::{Launch, Plan};
use super::{Fwd, fwd};
use crate::json::J;
use crate::reads::jspath::basename;
use crate::release::Release;

pub(super) fn emit(
    plan: &Plan,
    release: &Release,
    bundle_root: &str,
    home: &str,
    system_prompt_path: Option<String>,
    tool_env: EnvPairs,
    path_prepend: Vec<String>,
) -> Result<J, Fwd> {
    let Launch::Antigravity {
        path,
        hook_bin_dir,
        remote,
        ..
    } = &plan.launch
    else {
        return Err(fwd(crate::reason!("launch_mismatch")));
    };
    let req = &plan.req;
    let policy = req
        .get("hrcPolicy")
        .ok_or_else(|| fwd(crate::reason!("invalid_params")))?;
    let acp = plan.selection.antigravity_acp();
    let driver_kind = if acp { ACP_DRIVER } else { DRIVER };
    let mut args = if acp {
        vec![
            "acp".into(),
            format!("--gemini_dir={home}"),
            "--disable-telemetry".into(),
        ]
    } else {
        let mut args = vec![
            format!("--gemini_dir={home}"),
            "--model".into(),
            plan.selection.model.clone(),
        ];
        if let Some(effort) = &plan.selection.reasoning_effort {
            args.extend(["--effort".into(), effort.clone()]);
        }
        args
    };
    args.push("--dangerously-skip-permissions".into());
    let mut spec = spec_header(req)?;
    if let Some(key) = continuation_key(req).filter(|key| !key.is_empty()) {
        if !acp {
            args.extend(["--conversation".into(), key.to_owned()]);
        }
        spec.set(
            "continuation",
            J::obj([
                ("provider", J::str("google")),
                ("kind", J::str("conversation")),
                ("key", J::str(key)),
            ]),
        );
    }
    let mut driver = J::obj([("kind", J::str(driver_kind))]);
    if acp {
        driver.set("model", J::str(&plan.selection.model));
        driver.set("resumeFallback", J::str("fail"));
        if let Some(file) = &system_prompt_path {
            driver.set("systemPromptFile", J::str(file));
        }
        if let Some(effort) = &plan.selection.reasoning_effort {
            driver.set("reasoningEffort", J::str(effort));
        }
    } else {
        driver.set("terminalHost", J::str("hrcpty"));
        let mut launch = J::obj([("systemPromptMode", J::str("append"))]);
        if let Some(file) = &system_prompt_path {
            launch.set("systemPromptFile", J::str(file));
        }
        if let Some(prompt) = &plan.expanded_prompt {
            launch.set("initialPrompt", J::str(prompt));
            if !prompt.is_empty() {
                args.extend(["-i".into(), prompt.clone()]);
            }
        }
        spec.set("launch", launch);
    }

    let locked = locked_env(
        plan,
        vec![],
        tool_env
            .into_iter()
            .chain([
                ("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "true".into()),
                ("AGY_CLI_HIDE_ACCOUNT_INFO".into(), "true".into()),
                (HOOK_BIN_DIR.into(), hook_bin_dir.clone()),
                ("HARNESS_BROKER_SEAT_DIRECTORY".into(), plan.cwd.clone()),
                (
                    "HARNESS_BROKER_CONVERSATION_TITLE".into(),
                    conversation_title(plan),
                ),
            ])
            .chain((!acp && *remote).then(|| ("HARNESS_BROKER_REMOTE_CONTROL".into(), "1".into())))
            .collect(),
    );
    let mut process = process_spec(
        path,
        &args,
        &plan.cwd,
        &locked,
        &path_prepend,
        if acp { "jsonrpc-stdio" } else { "pty" },
    );
    if let Some(limits) = process_limits(policy) {
        process.set("limits", limits);
    }
    spec.set(
        "harness",
        J::obj([
            ("frontend", J::str(FRONTEND)),
            ("provider", J::str("google")),
            ("driver", J::str(driver_kind)),
        ]),
    );
    spec.set("process", process);
    spec.set(
        "interaction",
        J::obj([
            ("mode", J::str(if acp { "headless" } else { "interactive" })),
            ("turnConcurrency", J::str("single")),
            ("inputQueue", J::str("fifo")),
        ]),
    );
    spec.set("driver", driver);
    spec.set("correlation", broker_correlation(req)?);
    let mut start_request = J::obj([("spec", spec)]);
    if acp {
        let content = plan
            .expanded_prompt
            .as_deref()
            .filter(|text| !text.is_empty())
            .map(|text| J::obj([("type", J::str("text")), ("text", J::str(text))]))
            .into_iter()
            .collect();
        let format = req
            .get("materialization")
            .and_then(|m| m.get("responseFormat"));
        set_initial_input(plan, &mut start_request, content, format)?;
    }

    let mut warnings = plan.tool_warnings.clone();
    if acp && *remote {
        warnings.push(
            "Antigravity remote control is only available for interactive sessions; ignoring remote = true for headless ACP.".into(),
        );
    }
    if plan
        .system_prompt
        .as_ref()
        .is_some_and(|prompt| !prompt.append)
    {
        warnings.push(
            "Antigravity applies the system prompt as append. Replace mode is unavailable.".into(),
        );
    }
    finalize(
        plan,
        release,
        start_request,
        locked,
        &mut warnings,
        system_prompt_path,
        bundle_root,
    )
}

fn conversation_title(plan: &Plan) -> String {
    let project = plan
        .handle
        .project_id
        .clone()
        .unwrap_or_else(|| basename(&plan.cwd));
    let mut title = format!("{}@{project}", plan.agent_name);
    if let Some(task) = plan.handle.task_id.as_deref().filter(|t| !t.is_empty()) {
        title.push(':');
        title.push_str(task);
    }
    if let Some(lane) = plan
        .handle
        .lane
        .as_deref()
        .filter(|l| !l.is_empty() && *l != "main")
    {
        title.push('/');
        title.push_str(lane);
    }
    title
}
