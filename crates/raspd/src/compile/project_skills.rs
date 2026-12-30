//! The project's `agent-skills/` folder and the profile's
//! `exclude_skills_by_project`, both applied to the staged artifacts before
//! they are hashed, so every harness composes what is left.
use super::Fwd;
use super::fs_tree::{
    copy_dir_following, io_fwd, is_dir_follow, is_file_follow, mkdirp, rm_rf, write_json,
};
use super::selection::Harness;
use super::stage::Artifact;
use super::temp_lifecycle::unique_staging_dir;
use crate::json::J;
use crate::reads::jspath::join;
use std::collections::BTreeSet;
use std::fs;

pub const FOLDER: &str = "agent-skills";
const PLUGIN_NAME: &str = "project-skills";
const VERSION: &str = "0.0.0";
const DESCRIPTION: &str = "Project skills";

/// Stage each `<project_root>/agent-skills/<skill>/` that holds a SKILL.md as
/// one plugin. `None` when there is no such skill.
pub fn stage(
    project_root: &str,
    asp_home: &str,
    harness: Harness,
) -> Result<Option<Artifact>, Fwd> {
    let folder = join(&[project_root, FOLDER]);
    let skills: Vec<String> = child_names(&folder)?
        .into_iter()
        .filter(|name| is_skill(&folder, name))
        .collect();
    if skills.is_empty() {
        return Ok(None);
    }
    let dir = unique_staging_dir(asp_home, PLUGIN_NAME)?;
    let result = (|| {
        if harness == Harness::Antigravity {
            super::antigravity::plugins::write_manifest(&dir, PLUGIN_NAME, VERSION, DESCRIPTION)?;
        } else {
            mkdirp(&join(&[&dir, ".claude-plugin"]))?;
            write_json(
                &join(&[&dir, ".claude-plugin", "plugin.json"]),
                &J::obj([
                    ("name", J::str(PLUGIN_NAME)),
                    ("version", J::str(VERSION)),
                    ("description", J::str(DESCRIPTION)),
                ]),
            )?;
        }
        for name in &skills {
            copy_dir_following(&join(&[&folder, name]), &join(&[&dir, "skills", name]))?;
        }
        Ok(())
    })();
    if let Err(error) = result {
        let _ = fs::remove_dir_all(&dir);
        return Err(error);
    }
    Ok(Some(Artifact {
        space_key: format!("{PLUGIN_NAME}@local"),
        space_id: PLUGIN_NAME.into(),
        path: dir,
        plugin_name: PLUGIN_NAME.into(),
        plugin_version: VERSION.into(),
        settings: J::Obj(vec![]),
    }))
}

/// Keep one copy of every project skill's name: the agent's own, else the
/// project's. `project` is the project artifact's index; the composed spaces
/// come before it and the agent's own artifact after it.
pub fn keep_most_specific(artifacts: &[Artifact], project: usize) -> Result<(), Fwd> {
    let (spaces, rest) = artifacts.split_at(project);
    let (project, own) = (&rest[0], &rest[1..]);
    for name in child_names(&skills_dir(project))? {
        for space in spaces {
            remove(space, &name)?;
        }
        if own.iter().any(|a| is_skill(&skills_dir(a), &name)) {
            remove(project, &name)?;
        }
    }
    Ok(())
}

/// Remove the excluded skills from every artifact. Returns a warning for each
/// name that no artifact has.
pub fn exclude(artifacts: &[Artifact], excluded: &BTreeSet<String>) -> Result<Vec<String>, Fwd> {
    let mut warnings = vec![];
    for name in excluded {
        let mut found = false;
        for artifact in artifacts {
            found |= remove(artifact, name)?;
        }
        if !found {
            warnings.push(format!(
                "exclude_skills_by_project names \"{name}\", but this seat has no skill with that name."
            ));
        }
    }
    Ok(warnings)
}

fn skills_dir(artifact: &Artifact) -> String {
    join(&[&artifact.path, "skills"])
}

fn is_skill(dir: &str, name: &str) -> bool {
    is_file_follow(&join(&[dir, name, "SKILL.md"]))
}

/// The names directly in `dir`, none when it is not a directory.
fn child_names(dir: &str) -> Result<Vec<String>, Fwd> {
    if !is_dir_follow(dir) {
        return Ok(vec![]);
    }
    fs::read_dir(dir)
        .map_err(io_fwd)?
        .map(|entry| {
            Ok(entry
                .map_err(io_fwd)?
                .file_name()
                .to_string_lossy()
                .into_owned())
        })
        .collect()
}

/// Remove a skill from a staged artifact, and `skills/` itself once empty, so
/// the artifact reads like a space without skills. The name comes from the
/// listing: a path lookup would ignore case on some volumes.
fn remove(artifact: &Artifact, name: &str) -> Result<bool, Fwd> {
    let dir = skills_dir(artifact);
    let names = child_names(&dir)?;
    let path = join(&[&dir, name]);
    let is_entry = |path: &str| fs::symlink_metadata(path).is_ok_and(|m| !m.is_file());
    if !names.iter().any(|n| n == name) || !is_entry(&path) {
        return Ok(false);
    }
    rm_rf(&path)?;
    if names.len() == 1 {
        rm_rf(&dir)?;
    }
    Ok(true)
}
