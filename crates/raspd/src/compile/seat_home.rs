//! Helpers shared by persistent seat-home harnesses (Antigravity and Muse):
//! canonical seat keys, bypass permission checks, PATH binary lookup,
//! inventory-tracked owned-file sync, and space `pre_tool_use` hook selection.
use super::codex::hooks::safe_hook_path;
use super::fs_tree::{executable, io_fwd, mkdirp};
use super::materialize::atomic_write;
use super::util::hash;
use super::{Fwd, fwd};
use crate::disposition::Reason;
use crate::json::J;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};

pub(crate) fn seat_key(placement: &J) -> Option<String> {
    let session = placement.get("correlation")?.get("sessionRef")?;
    let scope = session.get("scopeRef")?.as_str()?;
    let lane = session.get("laneRef").and_then(J::as_str).unwrap_or("main");
    let lane = lane.strip_prefix("lane:").unwrap_or(lane);
    if scope.is_empty() || lane.is_empty() {
        return None;
    }
    Some(hash(&J::Arr(vec![J::str(scope), J::str(lane)]), false))
}

pub(super) fn bypass_enabled(req: &J, yolo: bool) -> bool {
    match req.get("hrcPolicy").and_then(|p| p.get("permissionPolicy")) {
        None => yolo,
        Some(policy) => policy.get("mode").and_then(J::as_str) == Some("allow"),
    }
}

pub(crate) fn find_on_path(env: &BTreeMap<String, String>, binary: &str) -> Option<String> {
    // Windows spells the variable `Path` and its executables `<name>.exe`.
    let path = env
        .iter()
        .find(|(name, _)| *name == "PATH" || cfg!(windows) && name.eq_ignore_ascii_case("PATH"))
        .map(|(_, value)| value)?;
    let binary = format!("{binary}{}", std::env::consts::EXE_SUFFIX);
    std::env::split_paths(path)
        .filter(|entry| entry.is_absolute())
        .map(|entry| entry.join(&binary))
        .find(|candidate| candidate.metadata().is_ok_and(|m| executable(&m)))
        .and_then(|path| path.into_os_string().into_string().ok())
}

pub(super) struct SelectedPreToolUseHook<'a> {
    pub(super) script: &'a str,
    pub(super) tools: Option<Vec<&'a str>>,
}

/// Filter `pre_tool_use` space hooks for `harnesses` (accepting omitted
/// harness or any listed name) and reject unsafe or absolute script paths.
pub(super) fn select_pre_tool_use_hooks<'a>(
    hooks: &'a [J],
    harnesses: &[&str],
    unsafe_reason: Reason,
) -> Result<Vec<SelectedPreToolUseHook<'a>>, Fwd> {
    let mut selected = vec![];
    for hook in hooks {
        if hook.get("event").and_then(J::as_str) != Some("pre_tool_use") {
            continue;
        }
        if let Some(harness) = hook.get("harness").and_then(J::as_str)
            && !harnesses.contains(&harness)
        {
            continue;
        }
        let script = hook.get("script").and_then(J::as_str).unwrap_or_default();
        if !safe_hook_path(script) || script.starts_with('/') {
            return Err(fwd(unsafe_reason));
        }
        let tools = hook
            .get("tools")
            .and_then(J::as_arr)
            .map(|items| items.iter().filter_map(J::as_str).collect());
        selected.push(SelectedPreToolUseHook { script, tools });
    }
    Ok(selected)
}

/// Synchronize compiler-owned files from `source` into `dest`, retiring only
/// files recorded in `inventory`. Never deletes recursively through a symlink.
pub(super) fn sync_owned_files(
    source: &Path,
    dest: &Path,
    inventory: &str,
    inventory_reason: Reason,
) -> Result<(), Fwd> {
    let previous = match fs::read(inventory) {
        Ok(bytes) => {
            let parsed = crate::json::parse(&bytes);
            parsed
                .as_ref()
                .and_then(J::as_arr)
                .and_then(|paths| {
                    paths
                        .iter()
                        .map(|path| {
                            let path = PathBuf::from(path.as_str()?);
                            (!path.as_os_str().is_empty()
                                && path
                                    .components()
                                    .all(|part| matches!(part, Component::Normal(_))))
                            .then_some(path)
                        })
                        .collect::<Option<BTreeSet<_>>>()
                })
                .ok_or_else(|| fwd(inventory_reason))?
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => BTreeSet::new(),
        Err(err) => return Err(io_fwd(err)),
    };
    let mut current = BTreeSet::new();
    if source.exists() {
        collect_files(source, Path::new(""), &mut current)?;
    }

    // Record newly owned paths before copying so a retry can retire them even
    // if the daemon exits midway through refreshing the home.
    let write_inventory = |paths: Vec<J>| atomic_write(inventory, &J::Arr(paths).to_json_pretty());
    write_inventory(
        previous
            .union(&current)
            .map(|p| J::str(p.to_string_lossy()))
            .collect(),
    )?;
    for stale in previous.difference(&current) {
        let path = dest.join(stale);
        match fs::symlink_metadata(&path) {
            Ok(meta) if !meta.is_dir() => match fs::remove_file(&path) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                Err(err) => return Err(io_fwd(err)),
            },
            Ok(_) => continue,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(io_fwd(err)),
        }
        for parent in path.ancestors().skip(1).take_while(|p| *p != dest) {
            if fs::remove_dir(parent).is_err() {
                break;
            }
        }
    }
    for rel in &current {
        let path = dest.join(rel);
        if let Some(parent) = path.parent() {
            mkdirp(&parent.to_string_lossy())?;
        }
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_symlink()) {
            fs::remove_file(&path).map_err(io_fwd)?;
        }
        fs::copy(source.join(rel), &path).map_err(io_fwd)?;
    }
    write_inventory(
        current
            .iter()
            .map(|p| J::str(p.to_string_lossy()))
            .collect(),
    )
}

fn collect_files(root: &Path, rel: &Path, files: &mut BTreeSet<PathBuf>) -> Result<(), Fwd> {
    for entry in fs::read_dir(root.join(rel)).map_err(io_fwd)? {
        let entry = entry.map_err(io_fwd)?;
        let path = rel.join(entry.file_name());
        let kind = entry.file_type().map_err(io_fwd)?;
        if kind.is_dir() {
            collect_files(root, &path, files)?;
        } else if kind.is_file() {
            files.insert(path);
        }
    }
    Ok(())
}
