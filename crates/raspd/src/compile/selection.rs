//! Harness selection: `resolveHarnessExecution` (harness-selection/resolve.ts)
//! over the native recipes of the catalog (catalog.ts), with each scalar's
//! provenance layer.
use super::profile_target::Profile;
use super::{CompileError, ToolPolicyRefusal, fwd, fwd_at};
use crate::json::J;
use crate::reads::jspath::basename;

/// The selection keys as the compile request spells them (`requested`) and as
/// summon directives and provisioning layers spell them.
pub(super) const REQUESTED: [&str; 5] = [
    "harness",
    "modelProvider",
    "model",
    "reasoningEffort",
    "presentation",
];
pub(super) const DIRECTIVES: [&str; 5] = [
    "harness",
    "model_provider",
    "model",
    "reasoning_effort",
    "presentation",
];

pub struct Selection {
    pub selection: J,
    pub model: String,
    pub reasoning_effort: Option<String>,
    pub harness: Harness,
    pub presentation: bool,
    pub tool_free: bool,
    /// The catalog's hrcpty variant (claude-hrcpty, codex-hrcpty): the same
    /// recipe hosted by hrc-pty's supervisor (catalog.ts).
    pub hrcpty: bool,
}

impl Selection {
    pub fn antigravity_acp(&self) -> bool {
        self.harness == Harness::Antigravity && !self.interactive()
    }

    /// compile-broker-plan.ts `codexTui`: presented, or codex-hrcpty, whose
    /// two variants both compile the attachable codex-tui shape.
    pub fn interactive(&self) -> bool {
        self.presentation || self.hrcpty
    }
}

/// Harness families with native recipes.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Harness {
    Antigravity,
    /// claude-code (claude-code-tmux).
    Claude,
    /// codex-app-server, presented (codex-tui) or headless.
    Codex,
    /// muse-cli (muse-cli-hrcpty).
    Muse,
}

const ANTIGRAVITY_MODELS: [&str; 4] = [
    "gemini-4-neon",
    "gemini-4-hydrogen",
    "gemini-4-carbon",
    "gemini-helium",
];

const ANTIGRAVITY_MODEL_FAMILIES: &[(&str, &str)] = &[
    ("neon", "gemini-4-neon"),
    ("hydrogen", "gemini-4-hydrogen"),
    ("carbon", "gemini-4-carbon"),
    ("helium", "gemini-helium"),
];

const CODEX_MODELS: [&str; 11] = [
    "gpt-5.6-terra",
    "gpt-6.2-sol",
    "gpt-6.3-astra",
    "gpt-6.2-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-astra",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-luna",
    "gpt-5.5",
];

const CODEX_MODEL_FAMILIES: &[(&str, &str)] = &[
    ("sol", "gpt-6.2-sol"),
    ("astra", "gpt-6.3-astra"),
    ("terra", "gpt-6.1-terra"),
    ("luna", "gpt-6-luna"),
];

const CLAUDE_MODELS: [&str; 6] = [
    "opus[1m]",
    "opus",
    "fable",
    "sonnet",
    "haiku",
    "claude-sonnet-4-5",
];

const MUSE_MODELS: [&str; 3] = ["muse-wonder-1.0", "muse-ember-1.1", "muse-spark-1.3"];

const MUSE_MODEL_FAMILIES: &[(&str, &str)] = &[
    ("wonder", "muse-wonder-1.0"),
    ("ember", "muse-ember-1.1"),
    ("spark", "muse-spark-1.3"),
];

pub(super) fn resolve_model_family(harness: Harness, model: &str) -> &str {
    let families = match harness {
        Harness::Antigravity => ANTIGRAVITY_MODEL_FAMILIES,
        Harness::Codex => CODEX_MODEL_FAMILIES,
        Harness::Muse => MUSE_MODEL_FAMILIES,
        Harness::Claude => &[],
    };
    families
        .iter()
        .find_map(|(family, id)| (*family == model).then_some(*id))
        .unwrap_or(model)
}

/// One wire-spelled provisioning layer (`toWireLayer`).
fn wire_layer(source: Option<&J>, snake: bool) -> Vec<(String, J)> {
    let Some(source) = source else { return vec![] };
    let mut out = vec![];
    for (wire, key) in REQUESTED
        .iter()
        .zip(if snake { DIRECTIVES } else { REQUESTED })
    {
        if let Some(v) = source.get(key) {
            out.push(((*wire).to_owned(), v.clone()));
        }
    }
    out
}

/// `selection.<key>:<value>@<layer that set it>`, a selection forward's detail.
fn picked(key: &str, value: &str, from: &Option<(J, &str)>) -> String {
    let source = from.as_ref().map_or("catalog-default", |(_, s)| *s);
    format!("selection.{key}:{value}@{source}")
}

/// Resolve selection for native recipes. Tool policy refusals are answered
/// by raspd even when a Bun upstream is configured.
pub(super) fn resolve_selection(
    req: &J,
    profile: &Profile,
    target: Option<&J>,
) -> Result<Selection, CompileError> {
    let agent_id = req
        .get("agent")
        .and_then(|a| a.get("id"))
        .and_then(J::as_str)
        .unwrap_or_default();
    let placement = req
        .get("placement")
        .ok_or_else(|| fwd(crate::reason!("invalid_params")))?;
    let agent_root = placement
        .get("agentRoot")
        .and_then(J::as_str)
        .unwrap_or_default();
    let agent_name = placement
        .get("bundle")
        .and_then(|b| b.get("agentName"))
        .and_then(J::as_str);
    let root_name = basename(agent_root);
    if let Some(mismatch) = [Some(root_name.as_str()), agent_name]
        .into_iter()
        .flatten()
        .find(|name| *name != agent_id)
    {
        return Err(fwd(crate::reason!("configured_context_mismatch"))
            .with_compile_message(format!(
                "Compilation agent {agent_id} disagrees with explicit context identity {mismatch}"
            ))
            .into());
    }
    let profile_layer: Vec<(String, J)> = {
        let scalars = J::Obj(profile.typed.provisioning.clone().unwrap_or_default());
        wire_layer(profile.typed.provisioning.as_ref().map(|_| &scalars), true)
    };
    let target_layer = wire_layer(target.and_then(|t| t.get("provisioning")), true);
    let directives = req
        .get("selectionContext")
        .and_then(|s| s.get("summonDirectives"));
    let summon_layer = wire_layer(directives, true);
    let requested: Vec<(String, J)> = match req.get("requested") {
        Some(J::Obj(f)) => f.clone(),
        _ => vec![],
    };
    let layers: [(&str, &Vec<(String, J)>); 4] = [
        ("compile-request", &requested),
        ("summon-directive", &summon_layer),
        ("project-target", &target_layer),
        ("agent-profile", &profile_layer),
    ];
    let scalar = |key: &str| -> Option<(J, &str)> {
        layers.iter().find_map(|(source, layer)| {
            layer
                .iter()
                .find(|(k, _)| k == key)
                .map(|(_, v)| (v.clone(), *source))
        })
    };
    let harness = scalar("harness");
    let harness_id = harness
        .as_ref()
        .and_then(|(v, _)| v.as_str())
        .unwrap_or("agent-harness");
    let tool_free = match directives.and_then(|d| d.get("tools")) {
        None => false,
        Some(v) if v.as_str() == Some("none") => true,
        Some(_) => return Err(ToolPolicyRefusal::Invalid.into()),
    };
    let hrcpty = matches!(
        harness_id,
        "claude-hrcpty" | "codex-hrcpty" | "antigravity-hrcpty" | "muse-hrcpty"
    );
    let (kind, default_provider, default_model, models): (Harness, &str, &str, &[&str]) =
        match harness_id {
            "antigravity" | "antigravity-hrcpty" => (
                Harness::Antigravity,
                "google",
                ANTIGRAVITY_MODELS[0],
                &ANTIGRAVITY_MODELS,
            ),
            "claude" | "claude-hrcpty" => {
                (Harness::Claude, "anthropic", "opus[1m]", &CLAUDE_MODELS)
            }
            "codex" | "codex-hrcpty" => (Harness::Codex, "openai-codex", "terra", &CODEX_MODELS),
            "muse-hrcpty" => (Harness::Muse, "meta", MUSE_MODELS[0], &MUSE_MODELS),
            _ if tool_free => return Err(ToolPolicyRefusal::Unsupported(harness_id.into()).into()),
            _ => {
                return Err(fwd_at(
                    crate::reason!("recipe_not_native"),
                    picked("harness", harness_id, &harness),
                )
                .into());
            }
        };
    if tool_free && kind != Harness::Claude {
        return Err(ToolPolicyRefusal::Unsupported(harness_id.into()).into());
    }
    let provider = scalar("modelProvider");
    let provider_id = provider
        .as_ref()
        .and_then(|(v, _)| v.as_str())
        .unwrap_or(default_provider);
    if provider_id != default_provider {
        return Err(fwd_at(
            crate::reason!("unsupported_model_provider"),
            picked("modelProvider", provider_id, &provider),
        )
        .into());
    }
    let model = scalar("model");
    let requested_model = match &model {
        Some((J::Str(m), _)) => m.as_str(),
        Some(_) => return Err(fwd(crate::reason!("model_shape")).into()),
        None => default_model,
    };
    let model_id = resolve_model_family(kind, requested_model);
    if !models.contains(&model_id) {
        return Err(fwd_at(
            crate::reason!("unsupported_model"),
            picked("model", model_id, &model),
        )
        .with_compile_message(format!(
            "Harness {harness_id} does not support model {model_id} from {provider_id}"
        ))
        .into());
    }
    let presentation = layers.iter().find_map(|(source, layer)| {
        layer
            .iter()
            .find(|(k, _)| k == "presentation")
            .and_then(|(_, v)| matches!(v, J::Bool(_)).then(|| (v.clone(), *source)))
    });
    let effort = scalar("reasoningEffort");
    let effort_id = match &effort {
        Some((J::Str(e), _)) => Some(e.clone()),
        Some(_) => return Err(fwd(crate::reason!("reasoning_effort_shape")).into()),
        None => None,
    };
    let source =
        |s: &Option<(J, &str)>| J::str(s.as_ref().map_or("catalog-default", |(_, src)| *src));
    let presented = presentation
        .as_ref()
        .map_or(harness_id != "antigravity", |(v, _)| *v == J::Bool(true));
    let mut selection = J::obj([
        ("harness", J::str(harness_id)),
        ("modelProvider", J::str(provider_id)),
        ("model", J::str(model_id)),
    ]);
    if let Some(e) = &effort_id {
        selection.set("reasoningEffort", J::str(e));
    }
    selection.set("presentation", J::Bool(presented));
    let mut provenance = J::obj([
        ("harness", source(&harness)),
        ("modelProvider", source(&provider)),
        ("model", source(&model)),
    ]);
    if effort_id.is_some() {
        provenance.set("reasoningEffort", source(&effort));
    }
    provenance.set("presentation", source(&presentation));
    selection.set("provenance", provenance);
    Ok(Selection {
        selection,
        model: model_id.to_owned(),
        reasoning_effort: effort_id,
        harness: kind,
        presentation: presented,
        tool_free,
        hrcpty: hrcpty || (harness_id == "antigravity" && presented),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reads::profile;

    fn parse(s: &str) -> J {
        crate::json::parse(s.as_bytes()).expect("json")
    }

    /// The selection inputs of a native birth request, with the requested harness.
    fn requesting(harness: &str) -> J {
        let mut req = parse(
            r#"{"agent":{"id":"clod"},
            "placement":{"agentRoot":"/a/clod","bundle":{"kind":"agent-project","agentName":"clod"}},
            "requested":{}}"#,
        );
        let mut requested = parse("{}");
        requested.set("harness", J::str(harness));
        req.set("requested", requested);
        req
    }

    #[test]
    fn selection_forwards_name_the_value_and_its_layer() {
        let profile = Profile {
            raw: parse("{}"),
            typed: profile::parse("version = 4\n").ok().expect("profile"),
        };
        let target = parse(r#"{"provisioning":{"model":"gpt-9"}}"#);
        let fail = |req: &J, target: Option<&J>| {
            resolve_selection(req, &profile, target).err().map(|error| {
                let CompileError::Forward(f) = error else {
                    panic!("expected a forward")
                };
                (f.reason.as_str(), f.detail.unwrap_or_default())
            })
        };
        assert_eq!(
            fail(&requesting("muse"), None),
            Some((
                "recipe_not_native",
                "selection.harness:muse@compile-request".to_owned()
            ))
        );
        assert_eq!(
            fail(&requesting("agent-harness"), None),
            Some((
                "recipe_not_native",
                "selection.harness:agent-harness@compile-request".to_owned()
            ))
        );
        assert_eq!(
            fail(&requesting("claude"), Some(&target)),
            Some((
                "unsupported_model",
                "selection.model:gpt-9@project-target".to_owned()
            ))
        );
        for (family, concrete) in [
            ("wonder", "muse-wonder-1.0"),
            ("ember", "muse-ember-1.1"),
            ("spark", "muse-spark-1.3"),
        ] {
            let mut req = requesting("muse-hrcpty");
            req.set(
                "requested",
                J::obj([
                    ("harness", J::str("muse-hrcpty")),
                    ("model", J::str(family)),
                ]),
            );
            let resolved = resolve_selection(&req, &profile, None)
                .ok()
                .expect("muse family");
            assert_eq!(resolved.model, concrete);
            assert_eq!(resolved.harness, Harness::Muse);
            assert!(resolved.hrcpty);
        }
        let mut bad_muse = requesting("muse-hrcpty");
        bad_muse.set(
            "requested",
            J::obj([
                ("harness", J::str("muse-hrcpty")),
                ("model", J::str("muse-wonder-1.0-contributor")),
            ]),
        );
        assert_eq!(
            fail(&bad_muse, None),
            Some((
                "unsupported_model",
                "selection.model:muse-wonder-1.0-contributor@compile-request".to_owned()
            ))
        );
    }
}
