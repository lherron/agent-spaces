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
const HOOK_COMMAND: &str = r#""${HARNESS_BROKER_HOOK_BIN_DIR:?}/harness-broker" antigravity-hook"#;

pub(crate) fn find_binary(env: &BTreeMap<String, String>) -> Option<String> {
    super::seat_home::find_on_path(env, "agy")
}
