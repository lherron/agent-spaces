//! Native Antigravity CLI compile inputs shared by launch and observation.
use std::collections::BTreeMap;

pub(super) mod hooks;
pub(super) mod plugins;
pub(crate) mod runtime_home;

pub(super) const HARNESS_ID: &str = "antigravity-hrcpty";
pub(super) const FRONTEND: &str = "antigravity-cli";
pub(super) const ACP_DRIVER: &str = "antigravity-acp";
pub(super) const DRIVER: &str = "antigravity-cli-hrcpty";
pub(super) const HOOK_BIN_DIR: &str = "HARNESS_BROKER_HOOK_BIN_DIR";
/// The broker bridge as a POSIX shell runs it.
const HOOK_COMMAND: &str = r#""${HARNESS_BROKER_HOOK_BIN_DIR:?}/harness-broker" antigravity-hook"#;

/// The broker bridge as agy runs a hook: `sh -c` on Unix, `cmd /c` on Windows.
fn hook_command() -> &'static str {
    if cfg!(windows) {
        r#""%HARNESS_BROKER_HOOK_BIN_DIR%/harness-broker" antigravity-hook"#
    } else {
        HOOK_COMMAND
    }
}

/// agy redraws its status line about every 300 ms while it works, and a broker
/// process per redraw is expensive with many seats. The shell itself drops a
/// redraw that repeats the last state. Idle always goes through: it is what
/// ends an interrupted turn.
fn status_line_script() -> String {
    format!(
        r#"IFS= read -r p; s=${{p##*'"agent_state":"'}}; s=${{s%%'"'*}}; f="${{HARNESS_BROKER_CALLBACK_SOCKET:?}}.status"; l=; [ -r "$f" ] && read -r l <"$f"; if [ "$s" = "$l" ] && [ "$s" != idle ]; then echo '{{}}'; else echo "$s" >"$f"; printf '%s\n' "$p" | {HOOK_COMMAND} --event StatusLine; fi"#
    )
}

pub(crate) fn find_binary(env: &BTreeMap<String, String>) -> Option<String> {
    super::seat_home::find_on_path(env, "agy")
}
