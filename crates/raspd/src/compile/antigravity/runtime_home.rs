//! Persistent home keyed by the canonical seat scope and lane. Only the paths
//! listed in the compile's plugin inventory are retired on a later compile.
use super::status_line_script;
use crate::compile::fs_tree::io_fwd;
use crate::compile::lockfile::{MATERIALIZATION, with_lock};
use crate::compile::materialize::atomic_write;
use crate::compile::plan::Plan;
use crate::compile::seat_home::sync_owned_files;
use crate::compile::temp_lifecycle::materialization_lock_path;
use crate::compile::{Fwd, lock_fwd};
use crate::json::J;
use crate::reads::jspath::join;
use std::fs;
use std::path::Path;

pub(crate) fn home_path(asp_home: &str, seat_key: &str) -> String {
    join(&[asp_home, "antigravity-homes", seat_key])
}

pub(in crate::compile) fn artifact_scope(asp_home: &str, seat_key: &str) -> String {
    join(&[asp_home, "antigravity-bundles", seat_key])
}

pub(in crate::compile) fn prepare(
    plan: &Plan,
    seat_key: &str,
    home: &str,
    bundle_root: &str,
) -> Result<(), Fwd> {
    // agy identifies its current workspace by its physical path (e.g.
    // /private/tmp on macOS). Trust that path before the child starts.
    let trusted_workspace = crate::reads::jspath::realpath(&plan.cwd).map_err(io_fwd)?;
    let lock = materialization_lock_path(&plan.asp_home, &format!("antigravity-{seat_key}"));
    with_lock(&lock, &MATERIALIZATION, || -> Result<(), Fwd> {
        let config = join(&[home, "config"]);
        let cli = join(&[home, "antigravity-cli"]);
        let prompt = plan
            .system_prompt
            .as_ref()
            .and_then(|sp| sp.prompt.as_deref())
            .unwrap_or("");
        let prompt_path = join(&[&config, "AGENTS.md"]);
        let acp = plan.selection.antigravity_acp();
        if acp {
            match fs::remove_file(&prompt_path) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => return Err(io_fwd(err)),
            }
        } else {
            atomic_write(&prompt_path, prompt)?;
        }
        sync_owned_files(
            Path::new(&join(&[bundle_root, "plugins"])),
            &Path::new(&config).join("plugins"),
            &join(&[&config, ".asp-plugin-files.json"]),
            crate::reason!("antigravity_home_inventory"),
        )?;
        let mut settings = J::obj([(
            "trustedWorkspaces",
            J::Arr(vec![J::str(trusted_workspace.to_string_lossy())]),
        )]);
        if !acp {
            #[cfg(unix)]
            let status_line = status_line_script();
            // agy runs the status line with `cmd /c` here, so the script needs a file.
            #[cfg(windows)]
            let status_line = {
                let path = join(&[&cli, "praesidium-status-line.sh"]);
                atomic_write(&path, &status_line_script())?;
                crate::compile::windows_hooks::command(&path)?
            };
            settings.set(
                "statusLine",
                J::obj([
                    ("type", J::str("command")),
                    ("command", J::str(status_line)),
                ]),
            );
        }
        settings.set("showTips", J::Bool(false));
        settings.set("showFeedbackSurvey", J::Bool(false));
        settings.set("notifications", J::Bool(false));
        atomic_write(&join(&[&cli, "settings.json"]), &settings.to_json_pretty())?;
        let onboarding = J::obj([
            ("consumerOnboardingComplete", J::Bool(true)),
            ("enterpriseOnboardingComplete", J::Bool(false)),
            ("onboardingComplete", J::Bool(true)),
        ]);
        atomic_write(
            &join(&[&cli, "cache", "onboarding.json"]),
            &onboarding.to_json_pretty(),
        )
    })
    .map_err(lock_fwd(crate::reason!("antigravity_home_lock")))?
}
