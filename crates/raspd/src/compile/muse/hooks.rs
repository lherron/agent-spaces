//! Space `pre_tool_use` hook selection and translation for Muse settings.json.
//! Hooks run in Muse's clean login environment, so every command references
//! its staged script by absolute path under the seat home.
use crate::compile::codex::hooks::safe_hook_path;
use crate::compile::seat_home::select_pre_tool_use_hooks;
use crate::compile::{Fwd, fwd};
use crate::json::J;
use crate::reads::jspath::join;

/// Select and validate a space's `pre_tool_use` hooks for Muse.
pub(super) fn space_hooks(space_id: &str, hooks: &[J]) -> Result<Vec<J>, Fwd> {
    let selected = select_pre_tool_use_hooks(
        hooks,
        &["muse", super::HARNESS_ID],
        crate::reason!("muse_space_hook_unsafe"),
    )?;
    if !selected.is_empty() && !safe_hook_path(space_id) {
        return Err(fwd(crate::reason!("muse_space_hook_unsafe")));
    }
    Ok(selected
        .into_iter()
        .map(|hook| {
            let mut out = J::obj([("script", J::str(hook.script))]);
            if let Some(tools) = hook.tools {
                out.set("tools", J::Arr(tools.into_iter().map(J::str).collect()));
            }
            out
        })
        .collect())
}

/// Build the `hooks` object for Muse's `settings.json` using absolute script
/// paths inside `config_muse`.
pub(super) fn settings_hooks(hook_sets: &[(String, Vec<J>)], config_muse: &str) -> J {
    let mut groups = vec![];
    for (space_id, hooks) in hook_sets {
        for hook in hooks {
            let Some(script) = hook.get("script").and_then(J::as_str) else {
                continue;
            };
            let rel = if script.starts_with("hooks/") {
                script.to_owned()
            } else {
                format!("hooks/{script}")
            };
            let abs = join(&[config_muse, "space-hooks", space_id, &rel]);
            let escaped = abs.replace('\'', "'\\''");
            let command = format!("p='{escaped}'; [ -x \"$p\" ] || exit 0; exec \"$p\"");
            let matcher = match hook.get("tools").and_then(J::as_arr) {
                None => String::new(),
                Some(tools) if tools.iter().any(|t| t.as_str() == Some("*")) => String::new(),
                Some(tools) => tools
                    .iter()
                    .filter_map(J::as_str)
                    .map(tool_name)
                    .collect::<Vec<_>>()
                    .join("|"),
            };
            let handler = J::obj([("type", J::str("command")), ("command", J::str(command))]);
            let mut group = J::Obj(vec![]);
            if !matcher.is_empty() {
                group.set("matcher", J::str(matcher));
            }
            group.set("hooks", J::Arr(vec![handler]));
            groups.push(group);
        }
    }
    if groups.is_empty() {
        J::Obj(vec![])
    } else {
        J::obj([("PreToolUse", J::Arr(groups))])
    }
}

fn tool_name(tool: &str) -> &str {
    match tool {
        "Bash" => "bash",
        other => other,
    }
}
