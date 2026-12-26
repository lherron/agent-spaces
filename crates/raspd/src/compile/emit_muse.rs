//! Emit the Muse Code CLI's hrc-pty launch and bind it to the selected release.
use super::antigravity::HOOK_BIN_DIR;
use super::broker_spec::{
    EnvPairs, broker_correlation, continuation_key, locked_env, process_limits, process_spec,
    spec_header,
};
use super::finalize::finalize;
use super::muse::{DRIVER, FRONTEND, HOME_ENV};
use super::plan::{Launch, Plan};
use super::{Fwd, fwd};
use crate::json::J;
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
    let Launch::Muse {
        path, hook_bin_dir, ..
    } = &plan.launch
    else {
        return Err(fwd(crate::reason!("launch_mismatch")));
    };
    let req = &plan.req;
    let policy = req
        .get("hrcPolicy")
        .ok_or_else(|| fwd(crate::reason!("invalid_params")))?;
    let resume_key = continuation_key(req).filter(|key| !key.is_empty());
    let mut args = Vec::new();
    if let Some(key) = resume_key {
        args.extend(["resume".into(), key.to_owned()]);
    }
    args.extend([
        "--yolo".into(),
        "--disable-request-user-input".into(),
        "--contributor-mode".into(),
        "off".into(),
        "--model".into(),
        plan.selection.model.clone(),
    ]);
    if let Some(effort) = &plan.selection.reasoning_effort {
        args.extend(["--reasoning-effort".into(), effort.clone()]);
    }

    let mut spec = spec_header(req)?;
    if let Some(key) = resume_key {
        spec.set(
            "continuation",
            J::obj([
                ("provider", J::str("meta")),
                ("kind", J::str("session")),
                ("key", J::str(key)),
            ]),
        );
    }

    let mut launch = J::obj([("systemPromptMode", J::str("append"))]);
    if let Some(file) = &system_prompt_path {
        launch.set("systemPromptFile", J::str(file));
    }
    if let Some(prompt) = &plan.expanded_prompt {
        launch.set("initialPrompt", J::str(prompt));
        // `muse resume` refuses a positional prompt; the driver types
        // `launch.initialPrompt` once the resumed TUI is ready.
        if resume_key.is_none() && !prompt.is_empty() {
            args.push(prompt.clone());
        }
    }
    spec.set("launch", launch);

    let locked = locked_env(
        plan,
        vec![],
        tool_env
            .into_iter()
            .chain([
                ("MUSE_NO_AUTO_UPDATE".into(), "1".into()),
                (HOME_ENV.into(), home.to_owned()),
                (HOOK_BIN_DIR.into(), hook_bin_dir.clone()),
            ])
            .collect(),
    );
    let mut process = process_spec(path, &args, &plan.cwd, &locked, &path_prepend, "pty");
    if let Some(limits) = process_limits(policy) {
        process.set("limits", limits);
    }
    spec.set(
        "harness",
        J::obj([
            ("frontend", J::str(FRONTEND)),
            ("provider", J::str("meta")),
            ("driver", J::str(DRIVER)),
        ]),
    );
    spec.set("process", process);
    spec.set(
        "interaction",
        J::obj([
            ("mode", J::str("interactive")),
            ("turnConcurrency", J::str("single")),
            ("inputQueue", J::str("fifo")),
        ]),
    );
    spec.set(
        "driver",
        J::obj([
            ("kind", J::str(DRIVER)),
            ("terminalHost", J::str("hrcpty")),
        ]),
    );
    spec.set("correlation", broker_correlation(req)?);
    let start_request = J::obj([("spec", spec)]);

    let mut warnings = plan.tool_warnings.clone();
    if plan
        .system_prompt
        .as_ref()
        .is_some_and(|prompt| !prompt.append)
    {
        warnings.push(
            "Muse applies the system prompt as append. Replace mode is unavailable.".into(),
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
