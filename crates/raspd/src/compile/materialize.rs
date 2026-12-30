//! The compile's writes under ASP_HOME's shared lock protocol: the global
//! lock's merge-write, each space's staged plugin artifact and the
//! agent-local plugin, the published target bundle and its prompt artifact,
//! the path filter, then the harness's runtime home and emission.
use super::agent_tools::agent_tool_env;
use super::broker_spec::path_filter_scope;
use super::bundle_publish::{self, TargetInput};
use super::claude_bundle;
use super::plan::{Launch, Plan};
use super::plugin_conflicts::check_skill_and_command_conflicts;
use super::temp_lifecycle::{materialization_lock_path, sweep_temp, write_prompt_artifact};
use super::util::{self, sanitize_segment, sha256_hex};
use super::workspace_trust::workspace_trust;
use super::{
    Fwd, Phases, antigravity, codex, emit_antigravity, emit_claude, emit_codex, emit_muse, fwd,
    lock_fwd, lock_schema, lockfile, muse, path_filter, project_skills, spaces, stage,
};
use crate::json::J;
use crate::reads::jspath::{basename, dirname, join, resolve};
use crate::release::Release;

pub(super) fn materialize_and_emit(
    mut plan: Plan,
    release: &Release,
    phases: &mut Phases,
) -> Result<J, Fwd> {
    let asp_home = &plan.asp_home;
    let target_name = plan.agent_name.clone();
    sweep_temp(asp_home);
    ensure_asp_home();
    phases.lap("temp-sweep");

    let new_lock = spaces::generate_lock(
        &target_name,
        &plan.compose,
        &plan.closure,
        &plan.integrities,
    );
    write_global_lock(asp_home, &plan.lock_path, &new_lock)?;

    // The plugin artifacts, then the bundle.
    let mut artifacts = vec![];
    let cleanup = |artifacts: &Vec<stage::Artifact>| {
        for a in artifacts {
            let _ = std::fs::remove_dir_all(&a.path);
        }
    };
    let staged = stage_artifacts(&plan, &mut artifacts).and_then(|warnings| {
        let hashes = artifacts
            .iter()
            .map(|a| bundle_publish::hash_directory(&a.path))
            .collect::<Result<Vec<_>, _>>()?;
        Ok((warnings, hashes))
    });
    let (warnings, hashes) = match staged {
        Ok(staged) => staged,
        Err(e) => {
            cleanup(&artifacts);
            return Err(e);
        }
    };
    plan.warnings.extend(warnings);
    // Only spaces carry a permissions.toml, and they come first.
    let mut permissions: Vec<_> = plan
        .space_plans
        .iter()
        .map(|sp| sp.permissions.clone())
        .collect();
    permissions.resize(artifacts.len(), None);
    let lock_target = new_lock
        .get("targets")
        .and_then(|t| t.get(&target_name))
        .cloned()
        .unwrap_or(J::Null);
    let identity_of = |k: &str| plan.identity.get(k).and_then(J::as_str).unwrap_or_default();
    let (public_scope_root, harness_id, generated_hooks) = match &plan.launch {
        Launch::Antigravity {
            seat_key, hooks, ..
        } => (
            antigravity::runtime_home::artifact_scope(asp_home, seat_key),
            antigravity::HARNESS_ID,
            Some(hooks),
        ),
        Launch::Muse { seat_key, .. } => (
            muse::runtime_home::artifact_scope(asp_home, seat_key),
            muse::HARNESS_ID,
            None,
        ),
        _ => (
            join(&[
                asp_home,
                "codex-homes",
                &format!(
                    "{}_{}",
                    sanitize_segment(identity_of("projectId")),
                    sanitize_segment(identity_of("agentId"))
                ),
            ]),
            bundle_publish::DEFAULT_HARNESS,
            None,
        ),
    };
    let input = TargetInput {
        harness_id,
        generated_hooks,
        target_name: &target_name,
        identity: &plan.identity,
        lock_target: &lock_target,
        codex_options: plan.codex_options.as_ref(),
        path_exclude: spaces::path_exclude(&plan.closure),
        public_scope_root,
    };
    let fingerprint = bundle_publish::fingerprint(&input, &artifacts, &hashes);
    let published = match &plan.launch {
        Launch::Antigravity { hooks, .. } => bundle_publish::publish_target(
            &input,
            &artifacts,
            &fingerprint,
            asp_home,
            "antigravity",
            |output, _| antigravity::plugins::compose(&artifacts, output, hooks),
        )
        .map(|output| (output, vec![])),
        Launch::Muse { .. } => bundle_publish::publish_target(
            &input,
            &artifacts,
            &fingerprint,
            asp_home,
            "muse",
            |output, _| muse::bundle::compose(&artifacts, output),
        )
        .map(|output| (output, vec![])),
        Launch::Codex { .. } => bundle_publish::publish_target(
            &input,
            &artifacts,
            &fingerprint,
            asp_home,
            "codex",
            |staging_output, _| {
                codex::bundle::compose_target(
                    &artifacts,
                    staging_output,
                    &target_name,
                    plan.codex_options.as_ref(),
                )
            },
        )
        .and_then(|output| codex::bundle::load_bundle(&output))
        .map(|b| (b.root_dir, vec![b.home])),
        Launch::Claude { statusline, .. } => claude_bundle::publish_claude_target(
            &input,
            &artifacts,
            &permissions,
            statusline,
            &fingerprint,
            asp_home,
        )
        .map(|b| (b.root_dir, b.plugin_dirs)),
    };
    let (bundle_root, plugin_dirs) = match published {
        Ok(p) => p,
        Err(e) => {
            cleanup(&artifacts);
            return Err(e);
        }
    };
    check_skill_and_command_conflicts(&plugin_dirs)?;

    // The system prompt artifact, inside the versioned bundle.
    let system_prompt_path = match &plan.system_prompt {
        Some(sp) => Some(write_prompt_artifact(
            &join(&[&bundle_root, ".asp-runtime-artifacts"]),
            sp.prompt.as_deref().unwrap_or(""),
        )?),
        None => None,
    };
    phases.lap("materialize");
    path_filter::prepare(&plan, &path_filter_scope(&plan), &input.path_exclude)?;

    if let Some(size) = phases.prompt_size.as_mut()
        && let Some(sp) = &plan.system_prompt
        && !matches!(plan.launch, Launch::Codex { .. })
    {
        size.zone(
            "system",
            sp.rendered
                .iter()
                .filter(|section| section.zone == "prompt"),
            None,
            false,
        );
    }
    match &plan.launch {
        Launch::Antigravity { seat_key, .. } => {
            let home = antigravity::runtime_home::home_path(asp_home, seat_key);
            if !plan.runtime_home_read_only {
                antigravity::runtime_home::prepare(&plan, seat_key, &home, &bundle_root)?;
            }
            phases.lap("antigravity-home");
            let (tool_env, path_prepend) = agent_tool_env(&plan)?;
            let emitted = emit_antigravity::emit(
                &plan,
                release,
                &bundle_root,
                &home,
                system_prompt_path,
                tool_env,
                path_prepend,
            );
            phases.lap("emit");
            emitted
        }
        Launch::Muse { seat_key, .. } => {
            let home = muse::runtime_home::home_path(asp_home, seat_key);
            if !plan.runtime_home_read_only {
                muse::runtime_home::prepare(&plan, seat_key, &home, &bundle_root)?;
            }
            phases.lap("muse-home");
            let (tool_env, path_prepend) = agent_tool_env(&plan)?;
            let emitted = emit_muse::emit(
                &plan,
                release,
                &bundle_root,
                &home,
                system_prompt_path,
                tool_env,
                path_prepend,
            );
            phases.lap("emit");
            emitted
        }
        Launch::Claude { .. } => {
            let bundle = claude_bundle::load_bundle(&bundle_root)?;
            // Workspace trust for the launch cwd (warnings, never failures).
            let mut warnings = workspace_trust(&plan.cwd)?;
            // Agent tool runtime env (mkdirs under the agent's var/) and its warnings.
            let (tool_env, path_prepend) = agent_tool_env(&plan)?;
            warnings.extend(plan.warnings.iter().cloned());
            let emitted = emit_claude::emit_claude(
                &plan,
                release,
                &bundle,
                system_prompt_path,
                &mut warnings,
                tool_env,
                path_prepend,
            );
            phases.lap("emit");
            emitted
        }
        Launch::Codex { .. } => {
            let bundle = codex::bundle::load_bundle(&bundle_root)?;
            // The shared home takes the task-invariant prompt; task-scoped
            // sections travel per invocation as developerInstructions.
            let (home_prompt, home_reminder) = match &plan.system_prompt {
                None => (None, None),
                Some(sp) => match &sp.task_scoped {
                    Some(t) => (t.prompt.clone(), t.reminder.clone()),
                    None => (
                        Some(sp.prompt.clone().unwrap_or_default()),
                        sp.reminder.clone(),
                    ),
                },
            };
            let project_id = plan.handle.project_id.clone().unwrap_or_default();
            let (codex_home, block_bytes) = if plan.runtime_home_read_only {
                (
                    codex::runtime_home::home_path(asp_home, &project_id, &target_name),
                    None,
                )
            } else {
                codex::runtime_home::prepare_runtime_home(&codex::runtime_home::Home {
                    asp_home,
                    project_id: &project_id,
                    target_name: &target_name,
                    bundle_root: &bundle_root,
                    cwd: &plan.cwd,
                    interactive: plan.selection.interactive(),
                    hook_events: plan
                        .selection
                        .interactive()
                        .then_some(&codex::runtime_home::TUI_HOOK_EVENTS[..]),
                    system_prompt: home_prompt.as_deref(),
                    reminder: home_reminder.as_deref(),
                })?
            };
            if let Some(size) = phases.prompt_size.as_mut() {
                let base = bundle.agents_bytes;
                if base > "<!-- Generated by agent-spaces. -->\n".len() || block_bytes.is_some() {
                    size.add("codex-home", "bundle", 0, base);
                }
                if let Some(sp) = &plan.system_prompt {
                    if let Some(block) = block_bytes {
                        let mut attributed = 0;
                        for (zone, text) in [
                            ("prompt", home_prompt.as_deref()),
                            ("reminder", home_reminder.as_deref()),
                        ] {
                            if let Some(text) = text {
                                attributed += size.zone(
                                    "codex-home",
                                    sp.rendered
                                        .iter()
                                        .filter(|section| !section.scoped && section.zone == zone),
                                    Some(text),
                                    true,
                                );
                            }
                        }
                        size.add(
                            "codex-home",
                            "framing",
                            0,
                            block.saturating_sub(attributed) + if base > 0 { 2 } else { 1 },
                        );
                    }
                    size.zone(
                        "codex-developer",
                        sp.rendered.iter().filter(|section| section.scoped),
                        None,
                        false,
                    );
                }
            }
            phases.lap("codex-home");
            let (tool_env, path_prepend) = agent_tool_env(&plan)?;
            let mut warnings = plan.warnings.clone();
            let emitted = emit_codex::emit_codex(
                &plan,
                release,
                emit_codex::CodexArtifacts {
                    bundle_root: &bundle_root,
                    home: &codex_home,
                    system_prompt_path,
                },
                &mut warnings,
                tool_env,
                path_prepend,
            );
            phases.lap("emit");
            emitted
        }
    }
}

/// Stage the composed spaces, the project's `agent-skills/` and the agent's
/// own components, in that order, then settle which skills the seat keeps.
/// Whatever was staged is in `artifacts`, also on an error. Returns warnings.
fn stage_artifacts(plan: &Plan, artifacts: &mut Vec<stage::Artifact>) -> Result<Vec<String>, Fwd> {
    let harness = plan.selection.harness;
    for sp in &plan.space_plans {
        artifacts.push(stage::stage_space(sp, &plan.asp_home, harness)?);
    }
    // A tool-free seat can't use skills. An agent that composes no space
    // (tabularasa, narrator) is meant to start bare.
    let project_root = plan
        .project_root
        .as_deref()
        .filter(|_| !plan.selection.tool_free && !plan.compose.is_empty());
    let mut project = None;
    if let Some(root) = project_root
        && let Some(a) = project_skills::stage(root, &plan.asp_home, harness)?
    {
        project = Some(artifacts.len());
        artifacts.push(a);
    }
    if let Some(local) = &plan.agent_local {
        artifacts.extend(stage::stage_agent_local(local, &plan.asp_home)?);
    }
    if let Some(project) = project {
        project_skills::keep_most_specific(artifacts, project)?;
    }
    if plan.selection.tool_free {
        return Ok(vec![]);
    }
    project_skills::exclude(artifacts, &plan.excluded_skills)
}

/// The global lock JSON, judged by the lock schema like Bun's readLockJson.
pub(super) fn parse_global_lock(bytes: &[u8]) -> Result<J, Fwd> {
    crate::json::parse(bytes)
        .filter(lock_schema::valid)
        .ok_or_else(|| fwd(crate::reason!("global_lock_invalid")))
}

/// Merge-write the generated lock under the lock file's own lock, reading
/// the current lock again under it: another writer may have changed it.
fn write_global_lock(asp_home: &str, lock_path: &str, new_lock: &J) -> Result<(), Fwd> {
    let lock_key = format!(
        "lock-file-{}",
        &sha256_hex(resolve(&[lock_path]).as_bytes())[..32]
    );
    let lock_lock = materialization_lock_path(asp_home, &lock_key);
    lockfile::with_lock(
        &lock_lock,
        &lockfile::MATERIALIZATION,
        || -> Result<(), Fwd> {
            let current = match std::fs::read(lock_path) {
                Ok(bytes) => Some(parse_global_lock(&bytes)?),
                Err(_) => None,
            };
            let merged = match &current {
                Some(c) => spaces::merge_locks(c, new_lock),
                None => new_lock.clone(),
            };
            atomic_write(lock_path, &format!("{}\n", merged.to_json_pretty()))
        },
    )
    .map_err(lock_fwd(crate::reason!("global_lock_lock")))?
}

/// `ensureAspHome()`: the process ASP_HOME's directories.
pub(super) fn ensure_asp_home() {
    let process_home = crate::reads::declaration::process_asp_home();
    for d in ["repo", "sources", "snapshots", "cache", "projects", "tmp"] {
        let _ = std::fs::create_dir_all(join(&[&process_home, d]));
    }
}

/// `atomicWriteJson`: temp file, fsync, rename.
pub(super) fn atomic_write(path: &str, content: &str) -> Result<(), Fwd> {
    let dir = dirname(path);
    std::fs::create_dir_all(&dir).map_err(|_| fwd(crate::reason!("atomic_write")))?;
    let tmp = join(&[
        &dir,
        &format!(
            ".{}.{}.tmp",
            basename(path),
            util::hex_bytes(&util::random_bytes::<6>()?)
        ),
    ]);
    let result = (|| -> std::io::Result<()> {
        use std::io::Write;
        #[cfg(unix)]
        use std::os::unix::fs::OpenOptionsExt;
        let mut opts = std::fs::OpenOptions::new();
        #[cfg(unix)]
        opts.mode(0o644);
        let mut f = opts.write(true).create(true).truncate(true).open(&tmp)?;
        f.write_all(content.as_bytes())?;
        f.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err(fwd(crate::reason!("atomic_write")));
    }
    Ok(())
}
