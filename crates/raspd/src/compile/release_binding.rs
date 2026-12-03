//! What the selected release's release.json binds a compile to: the Claude
//! statusline asset and the selected driver's worker (`executionRelease`).
use super::{Fwd, claude_bundle, fwd, s, scope::parse_scope_ref};
use crate::json::J;
use crate::reads::jspath::{dirname, join, resolve};
use crate::reads::patterns::validate_token;
use crate::release::Release;
use harness_broker_experimental::protocol::{DRIVER, Dispatch};
use serde::Deserialize;
use std::collections::HashSet;
use std::path::Path;

pub(super) fn release_statusline(release: &Release) -> Result<claude_bundle::Statusline, Fwd> {
    let manifest = release_manifest(release)?;
    let asset = manifest
        .get("assets")
        .and_then(|a| a.get("claude-statusline"));
    let (Some(path), Some(sha)) = (
        s(asset.and_then(|a| a.get("path"))),
        s(asset.and_then(|a| a.get("sha256"))),
    ) else {
        return Err(fwd(crate::reason!("release_statusline_missing")));
    };
    let root = release.root.to_string_lossy().into_owned();
    let full = resolve(&[&root, path]);
    if !full.starts_with(&format!("{root}/")) {
        return Err(fwd(crate::reason!("release_statusline_escapes")));
    }
    Ok(claude_bundle::Statusline {
        path: full,
        sha256: sha.to_owned(),
    })
}

/// The static hook command resolves to the same packaged broker as the worker.
pub(super) fn antigravity_hook_bin_dir(release: &Release, driver: &str) -> Result<String, Fwd> {
    let binding = execution_release(release, "harness-broker/0.2", driver, false, false)?;
    let executable = s(binding
        .get("worker")
        .and_then(|worker| worker.get("executable")))
    .ok_or_else(|| fwd(crate::reason!("release_workers")))?;
    Ok(dirname(executable))
}

fn release_manifest(release: &Release) -> Result<J, Fwd> {
    let bytes = std::fs::read(release.root.join("release.json"))
        .map_err(|_| fwd(crate::reason!("release_manifest")))?;
    crate::json::parse(&bytes).ok_or_else(|| fwd(crate::reason!("release_manifest")))
}

/// `executionRelease` for the selected driver's worker, from release.json's
/// worker bindings (aspd.ts `resolveAspdReleaseBinding`).
pub(super) fn execution_release(
    release: &Release,
    protocol: &str,
    driver: &str,
    presented: bool,
    use_rust: bool,
) -> Result<J, Fwd> {
    let manifest = release_manifest(release)?;
    if let Some(restrictions) = manifest.get("workerPresentation") {
        if !restrictions.is_record() {
            return Err(fwd(crate::reason!("release_workers")));
        }
        match s(restrictions.get(driver)) {
            Some("headless-only") if presented => {
                return Err(fwd(crate::reason!("release_worker_driver_unavailable")));
            }
            Some("headless-only") => {}
            _ if restrictions.get(driver).is_some() => {
                return Err(fwd(crate::reason!("release_workers")));
            }
            _ => {}
        }
    }
    let root = release.root.to_string_lossy().into_owned();
    let bindings = manifest
        .get("workerBindings")
        .filter(|b| b.is_record())
        .ok_or_else(|| fwd(crate::reason!("release_workers")))?;
    let mut workers: Vec<(String, String)> = vec![];
    for (driver, executable) in bindings.js_entries() {
        let name = executable
            .as_str()
            .ok_or_else(|| fwd(crate::reason!("release_workers")))?;
        let real = worker_executable(&manifest, &root, name)
            .ok_or_else(|| fwd(crate::reason!("release_workers")))?;
        workers.push((driver.to_owned(), real));
    }
    let (executable, mut hosted) = if use_rust {
        let alternative = manifest
            .get("workerAlternatives")
            .and_then(|a| a.get(DRIVER));
        let name = s(alternative.and_then(|a| a.get("executable")));
        let qualification = s(alternative.and_then(|a| a.get("qualification")));
        let executable = match (name, qualification) {
            (Some("harness-broker-experimental"), Some("headless-and-presented-codex/v1")) => {
                worker_executable(&manifest, &root, "harness-broker-experimental")
            }
            (Some("harness-broker-experimental"), Some("fresh-headless-codex-text/v1"))
                if !presented =>
            {
                worker_executable(&manifest, &root, "harness-broker-experimental")
            }
            _ => None,
        }
        .filter(|path| {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(path).is_ok_and(|meta| meta.permissions().mode() & 0o111 != 0)
        })
        .ok_or_else(|| fwd(crate::reason!("release_worker_driver_unavailable")))?;
        (executable, vec![DRIVER.to_owned()])
    } else {
        let Some((_, executable)) = workers.iter().find(|(d, _)| d == driver) else {
            return Err(fwd(crate::reason!("release_worker_driver_unavailable")));
        };
        let hosted = workers
            .iter()
            .filter(|(_, e)| e == executable)
            .map(|(d, _)| d.clone())
            .collect();
        (executable.clone(), hosted)
    };
    hosted.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    Ok(J::obj([
        ("releaseId", J::str(&release.release_id)),
        ("sourceCommit", J::str(&release.source_commit)),
        ("builtAt", J::str(&release.built_at)),
        ("releaseRoot", J::str(&root)),
        (
            "worker",
            J::obj([
                ("protocol", J::str(protocol)),
                ("executable", J::str(executable)),
                (
                    "hostedDrivers",
                    J::Arr(hosted.into_iter().map(J::Str).collect()),
                ),
                (
                    "argvPrefix",
                    J::Arr(["run", "--transport", "unix"].map(J::str).to_vec()),
                ),
            ]),
        ),
    ]))
}

fn worker_executable(manifest: &J, root: &str, name: &str) -> Option<String> {
    let launcher = s(manifest.get("executables")?.get(name)?.get("launcher"))?;
    let path = std::fs::canonicalize(join(&[root, launcher])).ok()?;
    (path.starts_with(root) && path != Path::new(root) && path.is_file())
        .then(|| path.to_string_lossy().into_owned())
}

#[derive(Deserialize)]
#[serde(tag = "schemaVersion", deny_unknown_fields)]
enum WorkerPolicy {
    #[serde(rename = "aspd-worker-policy/v1")]
    Scoped { overrides: Vec<ScopedOverride> },
    #[serde(rename = "aspd-worker-policy/v2")]
    Cohort { overrides: Vec<CohortOverride> },
}

#[derive(Deserialize, Eq, Hash, PartialEq)]
#[serde(deny_unknown_fields)]
struct ScopedOverride {
    agent: String,
    project: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CohortOverride {
    agent: String,
    scope: String,
    driver: String,
}

fn read_worker_policy(root: &Path) -> Result<Option<WorkerPolicy>, Fwd> {
    let Some(releases) = root
        .parent()
        .filter(|p| p.file_name().is_some_and(|n| n == "releases"))
    else {
        return Ok(None);
    };
    let Some(namespace) = releases.parent() else {
        return Ok(None);
    };
    let invalid = || fwd(crate::reason!("release_workers"));
    let bytes = match std::fs::read(namespace.join("worker-policy.json")) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(invalid()),
    };
    let policy: WorkerPolicy = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    let valid = match &policy {
        WorkerPolicy::Scoped { overrides } => {
            let mut seen = HashSet::new();
            overrides.iter().all(|entry| {
                validate_token(&entry.agent, "agent").is_none()
                    && validate_token(&entry.project, "project").is_none()
                    && seen.insert(entry)
            })
        }
        WorkerPolicy::Cohort { overrides } => {
            let mut seen = HashSet::new();
            overrides.iter().all(|entry| {
                validate_token(&entry.agent, "agent").is_none()
                    && entry.scope == "all-projects"
                    && entry.driver == DRIVER
                    && seen.insert(&entry.agent)
            })
        }
    };
    if !valid {
        return Err(invalid());
    }
    Ok(Some(policy))
}

struct ScopeSubject<'a> {
    declared_agent: &'a str,
    agent: String,
    placed_agent: Option<String>,
    project: Option<String>,
    scoped_match: bool,
    cohort_match: bool,
}

fn scope_subject(req: &J) -> Option<ScopeSubject<'_>> {
    let declared_agent = s(req.get("agent")?.get("id"))?;
    let scope_ref = s(req.get("correlation")?.get("scopeRef"))?;
    let scope = parse_scope_ref(scope_ref)?;
    let placement = req.get("placement")?;
    let placed_ref = placement
        .get("correlation")
        .and_then(|c| c.get("sessionRef"))
        .and_then(|r| r.get("scopeRef"));
    let placed = match placed_ref {
        Some(value) => value.as_str().and_then(parse_scope_ref),
        None => parse_scope_ref(scope_ref),
    };
    let agent_agrees = scope.agent_id == declared_agent
        && placed
            .as_ref()
            .is_some_and(|placed| placed.agent_id == scope.agent_id)
        && !placement.get("bundle").is_some_and(|bundle| {
            s(bundle.get("kind")) == Some("agent-project")
                && s(bundle.get("agentName")) != Some(scope.agent_id.as_str())
        });
    let scoped_match = agent_agrees
        && placed
            .as_ref()
            .is_some_and(|placed| placed.project_id == scope.project_id);
    let cohort_match =
        agent_agrees && placed_ref.is_none_or(|value| value.as_str() == Some(scope_ref));
    Some(ScopeSubject {
        declared_agent,
        agent: scope.agent_id,
        placed_agent: placed.map(|placed| placed.agent_id),
        project: scope.project_id,
        scoped_match,
        cohort_match,
    })
}

pub(super) fn uses_rust_codex(
    release: &Release,
    req: &J,
    execution: &J,
    presented: bool,
) -> Result<bool, Fwd> {
    let hosting = execution.get("hosting");
    let terminal_host = s(hosting.and_then(|h| h.get("terminalHost")));
    let process_execution = s(hosting.and_then(|h| h.get("processExecution")));
    let qualified_host = if presented {
        let surface = execution.get("presentationSurface");
        hosting.and_then(|h| h.get("terminalRequired")) == Some(&J::Bool(true))
            && s(surface.and_then(|s| s.get("terminalHost"))) == terminal_host
            && s(surface.and_then(|s| s.get("transport"))) == Some("websocket-unix")
            && matches!(
                (terminal_host, process_execution),
                (Some("tmux"), Some("broker-process"))
                    | (Some("hrcpty"), Some("supervisor-process"))
            )
    } else {
        terminal_host.is_none() && process_execution == Some("broker-process")
    };
    if !qualified_host
        || s(execution.get("driver")) != Some(DRIVER)
        || s(execution.get("protocol")) != Some("harness-broker/0.2")
        || s(hosting.and_then(|h| h.get("executionTransport"))) != Some("jsonrpc-stdio")
        || req
            .get("hrcPolicy")
            .and_then(|p| p.get("permissionPolicy"))
            .is_some_and(|p| s(p.get("mode")) != Some("deny"))
    {
        return Ok(false);
    }
    let Some(subject) = scope_subject(req) else {
        return Ok(false);
    };
    let Some(mut dispatch) = execution
        .get("dispatchRequest")
        .and_then(|d| serde_json::from_str::<serde_json::Value>(&d.to_json()).ok())
    else {
        return Ok(false);
    };
    // HRC removes locked keys from the dispatch channel when freezing the start.
    let locked = dispatch["startRequest"]["spec"]["process"]["lockedEnv"].clone();
    if let Some(env) = dispatch
        .get_mut("dispatchEnv")
        .and_then(serde_json::Value::as_object_mut)
    {
        env.retain(|key, _| locked.get(key).is_none());
    }
    // The standard HRC unix route supplies its keep-alive overlay after compile
    // when omitted. Any supplied overlay is validated by the same worker parser.
    let driver = &dispatch["startRequest"]["spec"]["driver"];
    if (driver["presentation"] == "codex-tui") != presented
        || driver["permissionPolicy"] != serde_json::json!({"mode":"deny"})
        || Dispatch::parse(&dispatch, true).is_err()
    {
        return Ok(false);
    }
    Ok(match read_worker_policy(&release.root)? {
        Some(WorkerPolicy::Scoped { overrides }) => {
            subject.scoped_match
                && overrides.iter().any(|entry| {
                    entry.agent == subject.agent
                        && Some(entry.project.as_str()) == subject.project.as_deref()
                })
        }
        Some(WorkerPolicy::Cohort { overrides }) => {
            let opted_in = overrides.iter().any(|entry| {
                entry.agent == subject.agent
                    || entry.agent == subject.declared_agent
                    || Some(entry.agent.as_str()) == subject.placed_agent.as_deref()
            });
            if opted_in && !subject.cohort_match {
                return Err(fwd(crate::reason!("configured_context_mismatch")));
            }
            opted_in
        }
        None => false,
    })
}
