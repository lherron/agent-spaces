//! Antigravity named hook groups and the static broker bridge.
use super::hook_command;
use crate::compile::Fwd;
use crate::compile::seat_home::select_pre_tool_use_hooks;
use crate::json::J;

pub(in crate::compile) fn bridge(acp: bool) -> J {
    let mut events = J::Obj(vec![]);
    for event in [
        "SessionStart",
        "PreInvocation",
        "PostInvocation",
        "PreToolUse",
        "PostToolUse",
        "Stop",
    ] {
        if acp && !matches!(event, "PreInvocation" | "Stop") {
            continue;
        }
        let handler = command(hook_command());
        let entry = match event {
            "PreToolUse" | "PostToolUse" => matched("*", handler),
            _ => handler,
        };
        events.set(event, J::Arr(vec![entry]));
    }
    J::obj([("praesidium-broker", events)])
}

pub(super) fn space(name: &str, hooks: &[J]) -> Result<Option<J>, Fwd> {
    let mut groups = vec![];
    for hook in select_pre_tool_use_hooks(
        hooks,
        &["antigravity", super::HARNESS_ID],
        crate::reason!("antigravity_space_hook_unsafe"),
    )? {
        #[cfg(windows)]
        let run = crate::compile::windows_hooks::command(&format!("./hooks/{}", hook.script))?;
        #[cfg(unix)]
        let run = format!("exec ./hooks/{}", hook.script);
        let matchers = match hook.tools {
            None => vec!["*"],
            Some(tools) => tools.into_iter().map(tool_name).collect(),
        };
        for matcher in matchers {
            groups.push(matched(matcher, command(&run)));
        }
    }
    Ok((!groups.is_empty()).then(|| J::obj([(name, J::obj([("PreToolUse", J::Arr(groups))]))])))
}

fn command(value: &str) -> J {
    J::obj([("type", J::str("command")), ("command", J::str(value))])
}

fn matched(matcher: &str, handler: J) -> J {
    J::obj([
        ("matcher", J::str(matcher)),
        ("hooks", J::Arr(vec![handler])),
    ])
}

fn tool_name(tool: &str) -> &str {
    match tool {
        "Bash" => "run_command",
        "Read" => "view_file",
        "Write" => "write_to_file",
        "Edit" => "replace_file_content",
        "Grep" => "grep_search",
        "Glob" => "find_by_name",
        _ => tool,
    }
}
