//! Native Muse Code CLI compile inputs shared by launch and observation.
use std::collections::BTreeMap;
use std::path::Path;

pub(super) mod bundle;
pub(super) mod hooks;
pub(crate) mod runtime_home;

pub(super) const HARNESS_ID: &str = "muse-hrcpty";
pub(super) const FRONTEND: &str = "muse-cli";
pub(super) const DRIVER: &str = "muse-cli-hrcpty";
pub(crate) const HOME_ENV: &str = "HARNESS_BROKER_MUSE_HOME";
pub(super) const MAX_AGENTS_MD_BYTES: usize = 65_536;

/// Resolve `muse` from `ASP_MUSE_PATH` (explicit override, no PATH fallback)
/// or from `PATH`.
pub(crate) fn find_binary(env: &BTreeMap<String, String>) -> Option<String> {
    if let Some(explicit) = env.get("ASP_MUSE_PATH").filter(|p| !p.is_empty()) {
        return Path::new(explicit)
            .metadata()
            .is_ok_and(|m| super::fs_tree::executable(&m))
            .then(|| explicit.clone());
    }
    super::seat_home::find_on_path(env, "muse")
}
