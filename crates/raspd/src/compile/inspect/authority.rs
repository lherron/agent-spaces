//! Identifier-only inspection on the aspc listener and aspd mount.
use super::{caller_context, caller_input, projects};
use crate::compile::{Fwd, Phases};
use crate::json::J;
use crate::logs::{Log, now_iso};
use crate::reads::{Env, declaration, jspath, profile, toml};
use crate::release::Release;
use std::collections::HashMap;

pub use projects::DEFAULT_ENDPOINT;

pub const CATALOG: &str = "aspc.catalogAgentInspection";
pub const INSPECT: &str = "aspc.inspectAgentSelection";
pub const METHODS: [&str; 2] = [CATALOG, INSPECT];

const REQUEST_VERSION: &str = "agent-inspection-request/v2";
const INVALID_SELECTION: &str = "INVALID_AGENT_INSPECTION_SELECTION";
const IDENTIFIERS: &[&str] = &[
    "agentId",
    "projectId",
    "mode",
    "scope",
    "lane",
    "harness",
    "presentation",
    "agentName",
    "taskId",
];

pub struct Error {
    pub code: &'static str,
    pub status: u16,
    pub message: String,
    pub issues: Vec<J>,
}

impl Error {
    fn new(code: &'static str, status: u16, message: impl Into<String>) -> Self {
        Self {
            code,
            status,
            message: message.into(),
            issues: vec![],
        }
    }

    fn invalid(method: &str, issue: J) -> Self {
        let (code, name) = if method == CATALOG {
            (
                "INVALID_ASPC_CATALOG_AGENT_INSPECTION_REQUEST",
                "catalogAgentInspection",
            )
        } else {
            (
                "INVALID_ASPC_INSPECT_AGENT_SELECTION_REQUEST",
                "inspectAgentSelection",
            )
        };
        Self {
            issues: vec![issue],
            ..Self::new(code, 400, format!("Invalid ASPC {name} request"))
        }
    }

    fn producer_failure(message: impl Into<String>) -> Self {
        Self::new("AGENT_INSPECTION_PRODUCER_FAILURE", 502, message)
    }
}

pub struct Authority {
    agents_root: Option<String>,
    projects: projects::Registry,
    release: Release,
}

struct Catalog {
    response: J,
    project_root: Option<String>,
    profiles: HashMap<String, J>,
}

impl Authority {
    pub fn new(release: Release, endpoint: reqwest::Url, log: Log) -> Result<Self, String> {
        let agents_root = declaration::agents_root(None, Env::process())
            .ok()
            .flatten()
            .map(|root| jspath::resolve(&[&root]));
        Ok(Self {
            agents_root,
            projects: projects::Registry::new(endpoint, log)?,
            release,
        })
    }

    /// `checkpoint` reports progress and lets the mount stop between phases.
    pub fn call(
        &self,
        method: &str,
        params: Option<&J>,
        checkpoint: impl Fn(&str) -> Result<(), Error>,
    ) -> Result<J, Error> {
        let params = validate(method, params)?;
        let (agent_id, request, project_id) = if method == CATALOG {
            (None, None, string(params, "projectId"))
        } else {
            let request = params
                .get("request")
                .ok_or_else(|| Error::producer_failure("Missing validated inspection request"))?;
            let identifiers = request.get("identifiers").ok_or_else(|| {
                Error::producer_failure("Missing validated inspection identifiers")
            })?;
            let agent_id = string(params, "agentId");
            if agent_id != string(identifiers, "agentId") {
                return Err(Error::new(
                    INVALID_SELECTION,
                    400,
                    "The selected agent id does not match the inspection request",
                ));
            }
            (agent_id, Some(request), string(identifiers, "projectId"))
        };
        checkpoint("catalog")?;
        let root = self
            .agents_root
            .as_deref()
            .filter(|root| jspath::is_directory(root))
            .ok_or_else(|| {
                Error::new(
                    "AGENT_INSPECTION_PRODUCER_UNAVAILABLE",
                    503,
                    "The canonical ASP agents root is unavailable",
                )
            })?;
        let include_thread_capability = method == CATALOG
            && matches!(params.get("includeThreadCapability"), Some(J::Bool(true)));
        let catalog =
            self.assemble_catalog(root, project_id, include_thread_capability, &checkpoint)?;
        let (Some(agent_id), Some(request)) = (agent_id, request) else {
            return Ok(catalog.response);
        };
        checkpoint("selection")?;
        let agents = catalog
            .response
            .get("agents")
            .and_then(J::as_arr)
            .ok_or_else(|| Error::producer_failure("Missing inspection catalog agents"))?;
        if !agents
            .iter()
            .any(|row| string(row, "agentId") == Some(agent_id))
        {
            return Err(Error::new(
                "AGENT_INSPECTION_AGENT_NOT_FOUND",
                404,
                format!("Agent source not found: {agent_id}"),
            ));
        }
        let selected = catalog
            .response
            .get("contexts")
            .and_then(|contexts| contexts.get(agent_id))
            .and_then(J::as_arr)
            .and_then(|options| {
                options.iter().find(|candidate| {
                    ["identifiers", "declaredOverrides"]
                        .into_iter()
                        .all(|key| same_record(candidate.get(key), request.get(key)))
                })
            })
            .ok_or_else(|| {
                Error::new(
                    INVALID_SELECTION,
                    400,
                    "The requested inspection context is not producer-listed",
                )
            })?;
        let project_root = catalog.project_root.as_deref().ok_or_else(|| {
            Error::producer_failure("Missing project root for the selected inspection context")
        })?;
        let agent_root = jspath::join(&[root, agent_id]);
        let profile = catalog.profiles.get(agent_id).cloned().ok_or_else(|| {
            Error::producer_failure(
                "The producer could not assemble the selected inspection context",
            )
        })?;

        checkpoint("probes")?;
        let mut context = evaluation_context(selected, profile, root, &agent_root, project_root)?;
        let responses = caller_context::record_probes(&context).map_err(native_failure)?;
        context.set(
            "serviceProbeInputs",
            J::obj([("responses", J::Arr(responses))]),
        );

        checkpoint("compile")?;
        caller_context::inspect_authority(
            request,
            &context,
            &self.release,
            &mut Phases::start(),
            &checkpoint,
        )
    }

    fn assemble_catalog(
        &self,
        root: &str,
        project_id: Option<&str>,
        include_thread_capability: bool,
        checkpoint: &impl Fn(&str) -> Result<(), Error>,
    ) -> Result<Catalog, Error> {
        let mut source = caller_input::catalog_sources(root, None, include_thread_capability)
            .map_err(native_failure)?;
        let Some(J::Arr(mut agents)) = source.remove("agents") else {
            return Err(Error::producer_failure("Missing source catalog agents"));
        };
        let mut contexts = J::Obj(vec![]);
        let mut profiles = HashMap::new();
        let mut project_root = None;
        if let Some(project_id) = project_id {
            checkpoint("project")?;
            project_root = Some(self.projects.resolve(project_id).ok_or_else(|| {
                Error::new(
                    "AGENT_INSPECTION_PROJECT_NOT_FOUND",
                    404,
                    format!("Project not found: {project_id}"),
                )
            })?);
            for row in &mut agents {
                let agent_id = string(row, "agentId")
                    .ok_or_else(|| {
                        Error::producer_failure("Missing source catalog agent identifier")
                    })?
                    .to_owned();
                let path = jspath::join(&[root, &agent_id, "agent-profile.toml"]);
                let Ok(text) = jspath::read_text(&path) else {
                    continue;
                };
                let (Ok(profile), Ok(raw)) = (profile::parse(&text), toml::parse(&text)) else {
                    continue;
                };
                let harness = profile.harness().unwrap_or("agent-harness");
                let identifiers = J::obj([
                    ("agentId", J::str(&agent_id)),
                    ("projectId", J::str(project_id)),
                    ("mode", J::str("task")),
                    (
                        "scope",
                        J::str(format!("agent:{agent_id}:project:{project_id}")),
                    ),
                    ("lane", J::str("main")),
                    ("harness", J::str(harness)),
                    ("presentation", J::Bool(false)),
                ]);
                row.set(
                    "defaultContextSummary",
                    caller_input::context_summary(&identifiers),
                );
                let mut presented = identifiers.clone();
                presented.set("presentation", J::Bool(true));
                let options = [identifiers, presented].map(|identifiers| {
                    J::obj([
                        ("identifiers", identifiers),
                        ("declaredOverrides", J::Obj(vec![])),
                    ])
                });
                contexts.set(&agent_id, J::Arr(options.into()));
                profiles.insert(agent_id, raw);
            }
        }
        Ok(Catalog {
            response: J::obj([
                ("projectId", project_id.map(J::str).unwrap_or(J::Null)),
                ("agents", J::Arr(agents)),
                ("contexts", contexts),
            ]),
            project_root,
            profiles,
        })
    }
}

pub(super) fn native_failure(error: Fwd) -> Error {
    // Refusals may carry internal paths and evaluation inputs in their details.
    Error::producer_failure(format!(
        "The producer could not inspect the source ({})",
        error.reason.as_str()
    ))
}

fn evaluation_context(
    selected: &J,
    profile: J,
    agents_root: &str,
    agent_root: &str,
    project_root: &str,
) -> Result<J, Error> {
    let identifiers = selected
        .get("identifiers")
        .ok_or_else(|| Error::producer_failure("Missing selected inspection identifiers"))?;
    let project_id = string(identifiers, "projectId")
        .ok_or_else(|| Error::producer_failure("Missing selected inspection project identifier"))?;
    let overrides = selected
        .get("declaredOverrides")
        .ok_or_else(|| Error::producer_failure("Missing selected inspection overrides"))?;
    let now = now_iso();
    let environment = J::Obj(
        std::env::vars_os()
            .filter_map(|(key, value)| {
                let value = value.to_string_lossy();
                (!value.is_empty()).then(|| (key.to_string_lossy().into_owned(), J::str(value)))
            })
            .collect(),
    );
    let inputs = J::obj([
        ("cwd", J::str(project_root)),
        ("environment", environment.clone()),
    ]);
    Ok(J::obj([
        (
            "schemaVersion",
            J::str("agent-inspection-evaluation-context/v2"),
        ),
        ("identifiers", identifiers.clone()),
        (
            "paths",
            J::obj([
                ("agentRoot", J::str(agent_root)),
                ("agentsRoot", J::str(agents_root)),
                ("projectRoot", J::str(project_root)),
                ("cwd", J::str(project_root)),
            ]),
        ),
        ("nowIso", J::str(&now)),
        ("environment", environment),
        ("predicateInputs", inputs.clone()),
        ("execInputs", inputs),
        (
            "serviceProbeInputs",
            J::obj([("responses", J::Arr(vec![]))]),
        ),
        ("scaffoldPackets", J::Arr(vec![])),
        ("agentProfile", profile),
        ("declaredOverrides", overrides.clone()),
        (
            "compileContext",
            J::obj([
                ("nowIso", J::str(now)),
                (
                    "idSalt",
                    J::str(format!("aspc-agent-inspection:{project_id}")),
                ),
                (
                    "toolchainManifest",
                    J::obj([("schemaVersion", J::str("compile-toolchain/v1"))]),
                ),
            ]),
        ),
    ]))
}

fn string<'a>(value: &'a J, key: &str) -> Option<&'a str> {
    value.get(key).and_then(J::as_str)
}

fn same_record(left: Option<&J>, right: Option<&J>) -> bool {
    left.zip(right).is_some_and(|(left, right)| {
        let entries = left.js_entries();
        entries.len() == right.js_entries().len()
            && entries
                .into_iter()
                .all(|(key, value)| right.get(key) == Some(value))
    })
}

fn identifier(value: Option<&J>) -> bool {
    value.and_then(J::as_str).is_some_and(|s| {
        s.len() <= 160
            && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._:@-".contains(&b))
    })
}

fn validate<'a>(method: &str, params: Option<&'a J>) -> Result<&'a J, Error> {
    let issue = |path: &str, code: &str, message: String| {
        Error::invalid(
            method,
            J::obj([
                ("path", J::str(path)),
                ("code", J::str(code)),
                ("message", J::str(message)),
            ]),
        )
    };
    let invalid = |path: &str, expectation: &str| {
        issue(
            path,
            "invalid_type",
            format!("{path} must be {expectation}"),
        )
    };
    let require_id = |value, path: &str| {
        if identifier(value) {
            Ok(())
        } else {
            Err(invalid(
                path,
                "a validated identifier of at most 160 characters",
            ))
        }
    };
    let record = |value: Option<&'a J>, path: &str, allowed: &[&str]| {
        let object = value
            .filter(|v| v.is_record())
            .ok_or_else(|| invalid(path, "an object"))?;
        if let Some((key, _)) = object
            .js_entries()
            .into_iter()
            .find(|(k, _)| !allowed.contains(k))
        {
            let path = format!("{path}.{key}");
            return Err(issue(
                &path,
                "forbidden_input",
                format!("{path} is not accepted"),
            ));
        }
        Ok(object)
    };
    if method == CATALOG {
        let params = record(params, "params", &["projectId", "includeThreadCapability"])?;
        if let Some(id) = params.get("projectId") {
            require_id(Some(id), "params.projectId")?;
        }
        if let Some(value) = params.get("includeThreadCapability")
            && !matches!(value, J::Bool(_))
        {
            return Err(invalid("params.includeThreadCapability", "a boolean"));
        }
        return Ok(params);
    }
    let params = record(params, "params", &["agentId", "request"])?;
    require_id(params.get("agentId"), "params.agentId")?;
    let request = record(
        params.get("request"),
        "params.request",
        &["schemaVersion", "identifiers", "declaredOverrides"],
    )?;
    if string(request, "schemaVersion") != Some(REQUEST_VERSION) {
        return Err(invalid("params.request.schemaVersion", REQUEST_VERSION));
    }
    let ids = record(
        request.get("identifiers"),
        "params.request.identifiers",
        IDENTIFIERS,
    )?;
    for key in &IDENTIFIERS[..6] {
        require_id(ids.get(key), &format!("params.request.identifiers.{key}"))?;
    }
    for key in ["agentName", "taskId"] {
        if let Some(value) = ids.get(key) {
            require_id(Some(value), &format!("params.request.identifiers.{key}"))?;
        }
    }
    if !profile::HARNESS_IDS.contains(&string(ids, "harness").unwrap_or_default()) {
        return Err(invalid(
            "params.request.identifiers.harness",
            "a supported harness id",
        ));
    }
    if !matches!(ids.get("presentation"), Some(J::Bool(_))) {
        return Err(invalid(
            "params.request.identifiers.presentation",
            "a boolean",
        ));
    }
    record(
        request.get("declaredOverrides"),
        "params.request.declaredOverrides",
        &["modelId", "reasoningEffort", "executionProfileId"],
    )?;
    if !caller_input::overrides(request.get("declaredOverrides")) {
        return Err(invalid(
            "params.request.declaredOverrides",
            "declared inspection overrides",
        ));
    }
    Ok(params)
}
