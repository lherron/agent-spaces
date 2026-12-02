//! The `aspd` provider's declarations: four observation types under one family.
use serde_json::{Map, Value, json};

fn payload(fields: &[(&str, &str)], required: &[&str], nullable: &[&str]) -> Value {
    let fields: Map<String, Value> = fields
        .iter()
        .map(|(name, kind)| ((*name).to_owned(), json!({ "kind": kind })))
        .collect();
    json!({"kind":"object","fields":fields,"required":required,"nullable":nullable})
}

fn observation(name: &str, key: &[&str], payload: Value, title: &str) -> Value {
    json!({
        "name": name,
        "schema_version": 1,
        "family": "aspd.observation",
        "root": true,
        "observation": true,
        "natural_key": key,
        "payload": payload,
        "hints": {"title_field": title},
    })
}

pub const CATALOG_INSPECTION: &str = "aspd.catalogAgentInspection";
pub const INSPECT_SELECTION: &str = "aspd.inspectAgentSelection";
pub const INSPECTION_TIMEOUT_SECS: u64 = 60;

pub fn inspection_operation(name: &str) -> Value {
    let (description, example) = if name == CATALOG_INSPECTION {
        (
            "List agent inspection selections for an optional project.",
            json!({}),
        )
    } else {
        (
            "Inspect a producer-listed agent selection.",
            json!({
                "agentId": "cody",
                "request": {
                    "schemaVersion": "agent-inspection-request/v2",
                    "identifiers": {
                        "agentId": "cody", "projectId": "agent-spaces",
                        "mode": "task", "scope": "agent:cody:project:agent-spaces",
                        "lane": "main", "harness": "codex-hrcpty", "presentation": false
                    },
                    "declaredOverrides": {}
                }
            }),
        )
    };
    // Both transports run the ASPC boundary validator to produce matching
    // refusals, including forbidden fields nested in the selection.
    json!({
        "name": name,
        "description": description,
        "fences": "none",
        "effect": "read",
        "long": true,
        "holds": true,
        "timeout": INSPECTION_TIMEOUT_SECS,
        "examples": [{"args": example}],
        "input": {"kind": "json"},
        "output": {"kind": "json"},
    })
}

pub fn declarations() -> Value {
    let service = payload(
        &[
            ("name", "string"),
            ("role", "string"),
            ("releaseId", "string"),
            ("sourceCommit", "string"),
            ("builtAt", "string"),
            ("raspdSourceCommit", "string"),
            ("socket", "string"),
            ("upstreamSocket", "string"),
            ("pid", "integer"),
            ("startedAt", "string"),
        ],
        &[
            "name",
            "role",
            "releaseId",
            "sourceCommit",
            "builtAt",
            "raspdSourceCommit",
            "socket",
            "upstreamSocket",
            "pid",
            "startedAt",
        ],
        &[],
    );
    let upstream = payload(
        &[
            ("name", "string"),
            ("socket", "string"),
            ("state", "string"),
            ("lastOkAt", "string"),
            ("lastFailureAt", "string"),
            ("lastError", "string"),
            ("failures", "integer"),
        ],
        &["name", "socket", "state", "failures"],
        &["lastOkAt", "lastFailureAt", "lastError"],
    );
    let op = payload(
        &[
            ("op", "string"),
            ("native", "integer"),
            ("relayed", "integer"),
            ("upstreamFailed", "integer"),
        ],
        &["op", "native", "relayed", "upstreamFailed"],
        &[],
    );
    let compile = payload(
        &[
            ("compileId", "string"),
            ("planHash", "string"),
            ("recipe", "string"),
            ("outcome", "string"),
            ("servedBy", "string"),
            ("durationMs", "integer"),
            ("completedAt", "string"),
        ],
        &[
            "compileId",
            "outcome",
            "servedBy",
            "durationMs",
            "completedAt",
        ],
        &["planHash", "recipe"],
    );
    json!({
        "provider": crate::PROVIDER,
        "version": "1",
        "node_families": [{
            "name": "aspd.observation",
            "domain_attributes": {
                "kind": "object",
                "fields": {"source": {"kind": "string"}},
                "required": ["source"],
            },
        }],
        "node_types": [
            observation("aspd.service", &["name"], service, "name"),
            observation("aspd.upstream", &["name"], upstream, "name"),
            observation("aspd.op", &["op"], op, "op"),
            observation("aspd.compile", &["compileId"], compile, "compileId"),
        ],
        "operations": [{
            "name": crate::OPERATION,
            "kind": "ingest",
            "description": "Project aspd's in-process service observations into its rebuildable graph.",
            "examples": [{"args": {}, "note": "The aspd ingest binding calls this with no configuration; attach it with ingest.attach."}],
            "writes": ["aspd.service", "aspd.upstream", "aspd.op", "aspd.compile"],
            "reports_catch_up": true,
            "input": {"kind": "object", "fields": {}},
            "output": {"kind": "object", "fields": {}},
        },
            inspection_operation(CATALOG_INSPECTION),
            inspection_operation(INSPECT_SELECTION),
        ],
    })
}
