//! Persistent Muse seat home keyed by the canonical seat scope and lane.
//!
//! Layout:
//!   $ASP_HOME/muse-homes/<seat key>/
//!     config/muse/
//!       AGENTS.md
//!       settings.json
//!       skills/<name>/
//!       space-hooks/<space_id>/...
//!       auth.json -> <operator_home>/.config/muse/auth.json
//!     config/<entry> -> <operator_home>/.config/<entry>       (everything except `muse`)
//!     data/muse/                                              (seat's own sessions & memory)
//!       feature-config -> <operator_home>/.local/share/muse/feature-config
//!     data/<entry> -> <operator_home>/.local/share/<entry>    (everything except `muse`)
//!
//! Safety invariant for operator links:
//!   - Every link points at the operator's real settings.
//!   - Refresh and stale-link cleanup inspect with `symlink_metadata`, unlink
//!     ONLY symlinks via `remove_file`, NEVER delete recursively through a link,
//!     and leave any real directory or file created by the seat untouched.
use super::hooks::settings_hooks;
use crate::compile::fs_tree::{io_fwd, is_file_follow, mkdirp, read_json};
#[cfg(windows)]
use crate::compile::fs_tree::symlink;
use crate::compile::lockfile::{MATERIALIZATION, with_lock};
use crate::compile::materialize::atomic_write;
use crate::compile::plan::Plan;
use crate::compile::seat_home::sync_owned_files;
use crate::compile::temp_lifecycle::materialization_lock_path;
use crate::compile::{Fwd, fwd, lock_fwd};
use crate::json::J;
use crate::reads::jspath::join;
use std::collections::BTreeSet;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::symlink;
use std::path::{Component, Path};

pub(crate) fn home_path(asp_home: &str, seat_key: &str) -> String {
    join(&[asp_home, "muse-homes", seat_key])
}

pub(in crate::compile) fn artifact_scope(asp_home: &str, seat_key: &str) -> String {
    join(&[asp_home, "muse-bundles", seat_key])
}

pub(in crate::compile) fn prepare(
    plan: &Plan,
    seat_key: &str,
    home: &str,
    bundle_root: &str,
) -> Result<(), Fwd> {
    let operator_home = crate::reads::homedir();
    let prompt = plan
        .system_prompt
        .as_ref()
        .and_then(|sp| sp.prompt.as_deref())
        .unwrap_or("");
    let lock = materialization_lock_path(&plan.asp_home, &format!("muse-{seat_key}"));
    with_lock(&lock, &MATERIALIZATION, || {
        prepare_home_contents(home, bundle_root, prompt, Path::new(&operator_home))
    })
    .map_err(lock_fwd(crate::reason!("muse_home_lock")))?
}

fn prepare_home_contents(
    home: &str,
    bundle_root: &str,
    prompt: &str,
    operator_home: &Path,
) -> Result<(), Fwd> {
    let config_dir = join(&[home, "config"]);
    let config_muse = join(&[&config_dir, "muse"]);
    let data_dir = join(&[home, "data"]);
    let data_muse = join(&[&data_dir, "muse"]);
    mkdirp(&config_muse)?;
    mkdirp(&data_muse)?;

    atomic_write(&join(&[&config_muse, "AGENTS.md"]), prompt)?;

    sync_owned_files(
        Path::new(&join(&[bundle_root, "owned"])),
        Path::new(&config_muse),
        &join(&[&config_muse, ".asp-owned-files.json"]),
        crate::reason!("muse_home_inventory"),
    )?;

    let mcp_path = join(&[bundle_root, "mcp_servers.json"]);
    let mcp_servers = if is_file_follow(&mcp_path) {
        read_json(&mcp_path, crate::reason!("mcp_config_shape"))?
    } else {
        J::Obj(vec![])
    };
    let hooks_path = join(&[bundle_root, "space-hooks.json"]);
    let hook_sets = if is_file_follow(&hooks_path) {
        let raw = read_json(&hooks_path, crate::reason!("muse_space_hook_unsafe"))?;
        raw.as_arr()
            .into_iter()
            .flatten()
            .filter_map(|entry| {
                let space_id = entry.get("spaceId")?.as_str()?.to_owned();
                let hooks = entry.get("hooks")?.as_arr()?.clone();
                Some((space_id, hooks))
            })
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    let settings = build_settings(mcp_servers, settings_hooks(&hook_sets, &config_muse));
    atomic_write(
        &join(&[&config_muse, "settings.json"]),
        &format!("{}\n", settings.to_json_pretty()),
    )?;

    sync_operator_link(
        &operator_home.join(".config").join("muse").join("auth.json"),
        Path::new(&config_muse).join("auth.json").as_path(),
    )?;
    // Muse picks a session's tools before it downloads Meta's feature switches,
    // so a home without them starts on built-in defaults that lack video.
    let operator_features = operator_home.join(".local/share/muse/feature-config");
    fs::create_dir_all(&operator_features).map_err(io_fwd)?;
    sync_operator_link(
        &operator_features,
        Path::new(&data_muse).join("feature-config").as_path(),
    )?;

    sync_operator_links(
        &operator_home.join(".config"),
        Path::new(&config_dir),
        "muse",
        &join(&[&config_muse, ".asp-config-links.json"]),
    )?;
    sync_operator_links(
        &operator_home.join(".local").join("share"),
        Path::new(&data_dir),
        "muse",
        &join(&[&config_muse, ".asp-data-links.json"]),
    )?;
    Ok(())
}

fn build_settings(mcp_servers: J, hooks: J) -> J {
    J::obj([
        ("schema_version", J::Num(1.0)),
        ("contributor_mode_enabled", J::Bool(true)),
        // Lance accepted this for all seats; it hides the notice each new home shows.
        ("contributor_mode_disclosure_acknowledged", J::Bool(true)),
        (
            "context",
            J::obj([
                ("foreign_personal_skills", J::Bool(false)),
                ("foreign_personal_rules", J::Bool(false)),
            ]),
        ),
        (
            "run",
            J::obj([("reminder_roster", J::obj([("agents", J::Arr(vec![]))]))]),
        ),
        (
            "tui",
            J::obj([
                ("welcome_shown", J::Bool(true)),
                ("foreign_context_notice_shown", J::Bool(true)),
                ("rules_import_offer_dismissed", J::Bool(true)),
            ]),
        ),
        ("mcp_servers", mcp_servers),
        ("hooks", hooks),
    ])
}

/// Maintain `seat_path` as a symlink to `operator_path` without ever
/// overwriting or removing a real file or directory.
fn sync_operator_link(operator_path: &Path, seat_path: &Path) -> Result<(), Fwd> {
    let operator_present = fs::metadata(operator_path).is_ok();
    match fs::symlink_metadata(seat_path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            if !operator_present {
                fs::remove_file(seat_path).map_err(io_fwd)?;
            } else if fs::read_link(seat_path).ok().as_deref() != Some(operator_path) {
                fs::remove_file(seat_path).map_err(io_fwd)?;
                symlink(operator_path, seat_path).map_err(io_fwd)?;
            }
        }
        Ok(_) => {
            // Leave a real file or directory alone.
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if operator_present {
                symlink(operator_path, seat_path).map_err(io_fwd)?;
            }
        }
        Err(err) => return Err(io_fwd(err)),
    }
    Ok(())
}

/// Link every direct child of `operator_dir` except `exclude` into `seat_dir`,
/// refreshing on each launch. Unlinks only symlinks recorded in `inventory`;
/// never deletes recursively through a link; leaves real directories and files
/// in `seat_dir` untouched.
fn sync_operator_links(
    operator_dir: &Path,
    seat_dir: &Path,
    exclude: &str,
    inventory: &str,
) -> Result<(), Fwd> {
    let previous = match fs::read(inventory) {
        Ok(bytes) => {
            let parsed = crate::json::parse(&bytes);
            parsed
                .as_ref()
                .and_then(J::as_arr)
                .and_then(|names| {
                    names
                        .iter()
                        .map(|entry| {
                            let name = entry.as_str()?;
                            let mut parts = Path::new(name).components();
                            match (parts.next(), parts.next()) {
                                (Some(Component::Normal(_)), None) if name != exclude => {
                                    Some(name.to_owned())
                                }
                                _ => None,
                            }
                        })
                        .collect::<Option<BTreeSet<_>>>()
                })
                .ok_or_else(|| fwd(crate::reason!("muse_home_inventory")))?
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => BTreeSet::new(),
        Err(err) => return Err(io_fwd(err)),
    };

    let mut desired = BTreeSet::new();
    match fs::read_dir(operator_dir) {
        Ok(entries) => {
            for entry in entries {
                let entry = entry.map_err(io_fwd)?;
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if name != exclude {
                    desired.insert(name);
                }
            }
        }
        Err(err)
            if matches!(
                err.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) => {}
        Err(err) => return Err(io_fwd(err)),
    }

    let write_inventory = |names: Vec<J>| atomic_write(inventory, &J::Arr(names).to_json_pretty());
    write_inventory(previous.union(&desired).map(J::str).collect())?;

    for stale in previous.difference(&desired) {
        let link_path = seat_dir.join(stale);
        match fs::symlink_metadata(&link_path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                // Unlink the symlink itself — never remove_dir_all.
                fs::remove_file(&link_path).map_err(io_fwd)?;
            }
            Ok(_) => {
                // A real directory or file in the seat home is left alone.
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(io_fwd(err)),
        }
    }

    for name in &desired {
        let target = operator_dir.join(name);
        let link_path = seat_dir.join(name);
        match fs::symlink_metadata(&link_path) {
            Ok(meta) if meta.file_type().is_symlink() => {
                if fs::read_link(&link_path).ok().as_deref() != Some(target.as_path()) {
                    fs::remove_file(&link_path).map_err(io_fwd)?;
                    symlink(&target, &link_path).map_err(io_fwd)?;
                }
            }
            Ok(_) => {
                // Seat created a real directory/file under the same name; leave alone.
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                symlink(&target, &link_path).map_err(io_fwd)?;
            }
            Err(err) => return Err(io_fwd(err)),
        }
    }

    write_inventory(desired.iter().map(J::str).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch_dir(label: &str) -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("time")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "raspd-muse-home-{label}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    #[test]
    fn operator_links_refresh_unlink_safely_and_preserve_real_dirs() {
        let root = scratch_dir("links");
        let operator = root.join("operator-home");
        let seat = root.join("seat-home");
        let bundle = root.join("bundle");

        // Operator settings: ~/.config/{gh,git,muse} and ~/.local/share/{nvim,muse}
        fs::create_dir_all(operator.join(".config/gh")).unwrap();
        fs::write(operator.join(".config/gh/hosts.yml"), "gh-sentinel").unwrap();
        fs::create_dir_all(operator.join(".config/git")).unwrap();
        fs::write(operator.join(".config/git/config"), "git-sentinel").unwrap();
        fs::create_dir_all(operator.join(".config/muse")).unwrap();
        fs::write(operator.join(".config/muse/auth.json"), "{\"tok\":1}").unwrap();
        fs::write(operator.join(".config/muse/settings.json"), "operator-muse").unwrap();
        fs::create_dir_all(operator.join(".local/share/nvim")).unwrap();
        fs::write(operator.join(".local/share/nvim/state"), "nvim-sentinel").unwrap();
        fs::create_dir_all(operator.join(".local/share/muse")).unwrap();
        fs::write(operator.join(".local/share/muse/op-session"), "op").unwrap();

        // Seat already created a real directory named `git` in config/ and a session in data/muse/
        fs::create_dir_all(seat.join("config/git")).unwrap();
        fs::write(seat.join("config/git/local"), "seat-git").unwrap();
        fs::create_dir_all(seat.join("data/muse/sessions")).unwrap();
        fs::write(seat.join("data/muse/sessions/keep.jsonl"), "keep").unwrap();

        // Empty bundle with owned/skills/alpha/SKILL.md
        fs::create_dir_all(bundle.join("owned/skills/alpha")).unwrap();
        fs::write(bundle.join("owned/skills/alpha/SKILL.md"), "alpha").unwrap();
        fs::write(bundle.join("mcp_servers.json"), "{}").unwrap();
        fs::write(bundle.join("space-hooks.json"), "[]").unwrap();

        prepare_home_contents(
            seat.to_str().unwrap(),
            bundle.to_str().unwrap(),
            "system prompt",
            &operator,
        )
        .unwrap();

        // gh and nvim are linked; muse is private; seat's real git dir is untouched.
        assert!(fs::symlink_metadata(seat.join("config/gh")).unwrap().file_type().is_symlink());
        assert_eq!(
            fs::read_link(seat.join("config/gh")).unwrap(),
            operator.join(".config/gh")
        );
        assert!(fs::symlink_metadata(seat.join("config/git")).unwrap().is_dir());
        assert!(!fs::symlink_metadata(seat.join("config/git")).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_to_string(seat.join("config/git/local")).unwrap(), "seat-git");
        assert!(!fs::symlink_metadata(seat.join("config/muse")).unwrap().file_type().is_symlink());
        assert!(fs::symlink_metadata(seat.join("config/muse/auth.json")).unwrap().file_type().is_symlink());
        assert_eq!(
            fs::read_link(seat.join("config/muse/auth.json")).unwrap(),
            operator.join(".config/muse/auth.json")
        );
        assert_eq!(
            fs::read_link(seat.join("data/muse/feature-config")).unwrap(),
            operator.join(".local/share/muse/feature-config")
        );
        assert!(fs::symlink_metadata(seat.join("data/nvim")).unwrap().file_type().is_symlink());
        assert!(!fs::symlink_metadata(seat.join("data/muse")).unwrap().file_type().is_symlink());
        assert_eq!(
            fs::read_to_string(seat.join("data/muse/sessions/keep.jsonl")).unwrap(),
            "keep"
        );
        assert_eq!(
            fs::read_to_string(seat.join("config/muse/AGENTS.md")).unwrap(),
            "system prompt"
        );
        assert_eq!(
            fs::read_to_string(seat.join("config/muse/skills/alpha/SKILL.md")).unwrap(),
            "alpha"
        );

        // Now remove `gh` from operator's ~/.config (move aside to verify target intact)
        // and replace `nvim` with a stale link pointing elsewhere, and remove alpha skill.
        let moved_gh = root.join("moved-gh");
        fs::rename(operator.join(".config/gh"), &moved_gh).unwrap();
        // Point seat/config/gh to moved_gh to verify unlinking does NOT delete through the link!
        fs::remove_file(seat.join("config/gh")).unwrap();
        symlink(&moved_gh, seat.join("config/gh")).unwrap();
        fs::remove_dir_all(bundle.join("owned/skills/alpha")).unwrap();

        prepare_home_contents(
            seat.to_str().unwrap(),
            bundle.to_str().unwrap(),
            "updated prompt",
            &operator,
        )
        .unwrap();

        // Stale link unlinked, target directory completely untouched!
        assert!(fs::symlink_metadata(seat.join("config/gh")).is_err());
        assert_eq!(
            fs::read_to_string(moved_gh.join("hosts.yml")).unwrap(),
            "gh-sentinel"
        );
        // Real seat git dir and data/muse sessions remain untouched; alpha skill retired.
        assert_eq!(fs::read_to_string(seat.join("config/git/local")).unwrap(), "seat-git");
        assert_eq!(
            fs::read_to_string(seat.join("data/muse/sessions/keep.jsonl")).unwrap(),
            "keep"
        );
        assert!(!seat.join("config/muse/skills/alpha/SKILL.md").exists());
        assert_eq!(
            fs::read_to_string(seat.join("config/muse/AGENTS.md")).unwrap(),
            "updated prompt"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
