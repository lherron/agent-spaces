//! Stage and compose spaces into Muse's flat bundle layout (skills, space
//! hook scripts, and merged MCP server definitions).
use super::hooks;
use crate::compile::fs_tree::{
    copy_dir_following, io_fwd, is_dir_follow, is_file_follow, mkdirp, read_json, rm_rf, write_json,
};
use crate::compile::space_plan::SpacePlan;
use crate::compile::stage::Artifact;
use crate::compile::{Fwd, fwd_at};
use crate::json::J;
use crate::reads::jspath::join;
use std::fs;

/// Validate and extract `mcpServers` from a space's `mcp/mcp.json`.
pub(in crate::compile) fn project_mcp(source: &str) -> Result<Option<J>, Fwd> {
    let path = join(&[source, "mcp", "mcp.json"]);
    if !is_file_follow(&path) {
        return Ok(None);
    }
    let config = read_json(&path, crate::reason!("mcp_config_shape"))?;
    let Some(J::Obj(servers)) = config.get("mcpServers").cloned() else {
        return Err(fwd_at(crate::reason!("mcp_config_shape"), path));
    };
    let reason = crate::reason!("muse_mcp_transport_unsupported");
    for (name, server) in &servers {
        let nonempty_string = |value: &J| value.as_str().is_some_and(|s| !s.trim().is_empty());
        let declared = server.get("type");
        let supported = match (server.get("command"), server.get("url")) {
            (Some(command), None) => {
                nonempty_string(command) && declared.is_none_or(|d| d.as_str() == Some("stdio"))
            }
            (None, Some(url)) => {
                nonempty_string(url)
                    && declared
                        .is_none_or(|d| matches!(d.as_str(), Some("http" | "streamable-http")))
            }
            _ => false,
        };
        if !supported {
            return Err(fwd_at(reason, format!("{path}: {name}")));
        }
    }
    Ok(Some(J::Obj(servers)))
}

pub(in crate::compile) fn stage_space(plan: &SpacePlan, dir: &str) -> Result<(), Fwd> {
    let src = &plan.input.content_dir;
    let result = (|| {
        mkdirp(dir)?;
        let skills = join(&[src, "skills"]);
        if is_dir_follow(&skills) {
            copy_dir_following(&skills, &join(&[dir, "skills"]))?;
        }
        if let Some(servers) = &plan.muse_mcp {
            write_json(&join(&[dir, "mcp_servers.json"]), servers)?;
        }
        let selected = hooks::space_hooks(&plan.input.id, plan.hooks.as_deref().unwrap_or_default())?;
        if !selected.is_empty() {
            let hooks_dir = join(&[src, "hooks"]);
            if is_dir_follow(&hooks_dir) {
                copy_dir_following(&hooks_dir, &join(&[dir, "hooks"]))?;
            }
            write_json(&join(&[dir, "space-hooks.json"]), &J::Arr(selected))?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(dir);
    }
    result
}

pub(in crate::compile) fn compose(
    artifacts: &[Artifact],
    output: &str,
) -> Result<Vec<String>, Fwd> {
    let owned = join(&[output, "owned"]);
    let skills_out = join(&[&owned, "skills"]);
    mkdirp(&owned)?;
    let mut mcp_servers = J::Obj(vec![]);
    let mut hook_sets = vec![];
    for artifact in artifacts {
        let src_skills = join(&[&artifact.path, "skills"]);
        if is_dir_follow(&src_skills) {
            merge_skills(&src_skills, &skills_out)?;
        }
        let mcp_path = join(&[&artifact.path, "mcp_servers.json"]);
        if is_file_follow(&mcp_path) {
            let servers = read_json(&mcp_path, crate::reason!("mcp_config_shape"))?;
            for (name, def) in servers.js_entries() {
                mcp_servers.set(name, def.clone());
            }
        }
        let hooks_path = join(&[&artifact.path, "space-hooks.json"]);
        if is_file_follow(&hooks_path) {
            let list = read_json(&hooks_path, crate::reason!("muse_space_hook_unsafe"))?;
            let src_hooks = join(&[&artifact.path, "hooks"]);
            if is_dir_follow(&src_hooks) {
                let dest_hooks = join(&[&owned, "space-hooks", &artifact.space_id, "hooks"]);
                rm_rf(&dest_hooks)?;
                copy_dir_following(&src_hooks, &dest_hooks)?;
            }
            hook_sets.push(J::obj([
                ("spaceId", J::str(&artifact.space_id)),
                ("hooks", list),
            ]));
        }
    }
    let mcp_out = join(&[output, "mcp_servers.json"]);
    let hooks_out = join(&[output, "space-hooks.json"]);
    write_json(&mcp_out, &mcp_servers)?;
    write_json(&hooks_out, &J::Arr(hook_sets))?;
    Ok(vec![mcp_out, hooks_out])
}

fn merge_skills(src_skills: &str, dest_skills: &str) -> Result<(), Fwd> {
    let mut entries: Vec<(String, fs::FileType)> = vec![];
    for entry in fs::read_dir(src_skills).map_err(io_fwd)? {
        let entry = entry.map_err(io_fwd)?;
        entries.push((
            entry.file_name().to_string_lossy().into_owned(),
            entry.file_type().map_err(io_fwd)?,
        ));
    }
    entries.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    for (name, ft) in entries {
        let src = join(&[src_skills, &name]);
        if !ft.is_dir() && !(ft.is_symlink() && is_dir_follow(&src)) {
            continue;
        }
        let dest = join(&[dest_skills, &name]);
        rm_rf(&dest)?;
        copy_dir_following(&src, &dest)?;
    }
    Ok(())
}
