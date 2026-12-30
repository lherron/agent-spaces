//! `parseAgentProfile` (core/config/src/core/config/agent-profile-toml.ts):
//! the same checks in the same order, failing on the first with Bun's message,
//! and the fields `resolveRuntimeDeclaration` reads.
use super::Forward;
use super::patterns::{is_node_id, is_space_ref, is_token_chars, validate_token};
use super::toml::{self, TomlError};
use crate::json::J;
use std::collections::{BTreeMap, BTreeSet};

pub const HARNESS_IDS: [&str; 9] = [
    "agent-harness",
    "claude",
    "claude-hrcpty",
    "codex",
    "codex-hrcpty",
    "antigravity-hrcpty",
    "antigravity",
    "muse-hrcpty",
    "muse",
];
const RUN_MODES: [&str; 4] = ["query", "heartbeat", "task", "maintenance"];
const ROSTER_SLOT_TOKENS: [&str; 10] = [
    "nova", "comet", "pulsar", "quasar", "meteor", "aurora", "zenith", "eclipse", "orbit", "cosmos",
];
/// `PROVISIONING_SCALAR_KINDS` order, with each key's kind.
pub const SCALARS: [(&str, bool); 10] = [
    ("harness", false),
    ("model_provider", false),
    ("model", false),
    ("reasoning_effort", false),
    ("presentation", true),
    ("node", false),
    ("yolo", true),
    ("sandbox", false),
    ("approval", false),
    ("remote", true),
];

#[derive(Default)]
pub struct Placement {
    /// `participant-only` when set.
    pub launch: Option<String>,
    pub pins: Vec<(String, J)>,
    pub homes: Vec<(String, J)>,
}

#[derive(Default)]
pub struct Profile {
    pub operator: Option<bool>,
    pub thread_capable: bool,
    pub placement: Option<Placement>,
    /// The `[provisioning]` scalars, by key.
    pub provisioning: Option<Vec<(String, J)>>,
    pub identity_role: Option<String>,
    pub identity_display: Option<String>,
    pub identity_avatar: Option<String>,
    pub priming: Option<String>,
    pub priming_file: Option<String>,
    pub priming_append_by_project: BTreeMap<String, String>,
    /// Skill directory names the agent's seats go without, by project id.
    pub exclude_skills_by_project: BTreeMap<String, BTreeSet<String>>,
}

impl Profile {
    pub fn append_project_priming(
        &self,
        base: Option<String>,
        project_id: Option<&str>,
    ) -> Option<String> {
        let addition = project_id
            .and_then(|id| self.priming_append_by_project.get(id))
            .filter(|prompt| !prompt.is_empty());
        match addition {
            Some(prompt) => match base.filter(|p| !p.is_empty()) {
                Some(base) => Some(format!("{base}\n{prompt}")),
                None => Some(prompt.clone()),
            },
            None => base,
        }
    }

    pub fn scalar(&self, key: &str) -> Option<&J> {
        self.provisioning
            .as_ref()?
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
    }
    pub fn harness(&self) -> Option<&str> {
        match self.scalar("harness") {
            Some(J::Str(s)) => Some(s),
            _ => None,
        }
    }
}

pub enum ProfileError {
    /// `ConfigValidationError`'s message.
    Invalid(String),
    Forward(Forward),
}

type R<T> = Result<T, ProfileError>;

const INVALID_PROFILE: &str = "Invalid agent-profile.toml:";

fn fail<T>(path: &str, message: impl Into<String>) -> R<T> {
    Err(ProfileError::Invalid(format!(
        "{INVALID_PROFILE}\n  {path}: {}",
        message.into()
    )))
}

fn assert_only_keys(value: &J, allowed: &[&str], path: &str) -> R<()> {
    for (key, _) in value.js_entries() {
        if !allowed.contains(&key) {
            return fail(
                &format!("{path}/{key}"),
                format!("unknown property \"{key}\""),
            );
        }
    }
    Ok(())
}

fn string_array(value: Option<&J>, path: &str) -> R<Option<Vec<String>>> {
    match value {
        None => Ok(None),
        Some(J::Arr(items)) if items.iter().all(|i| matches!(i, J::Str(_))) => Ok(Some(
            items
                .iter()
                .map(|i| match i {
                    J::Str(s) => s.clone(),
                    _ => unreachable!(),
                })
                .collect(),
        )),
        Some(_) => fail(path, "must be an array of strings"),
    }
}

fn optional_string(value: &J, key: &str, path: &str) -> R<Option<String>> {
    match value.get(key) {
        None => Ok(None),
        Some(J::Str(s)) => Ok(Some(s.clone())),
        Some(_) => fail(&format!("{path}/{key}"), "must be a string"),
    }
}

fn optional_enum(value: &J, key: &str, allowed: &[&str], label: &str, path: &str) -> R<()> {
    if let Some(parsed) = optional_string(value, key, path)?
        && !allowed.contains(&parsed.as_str())
    {
        return fail(
            &format!("{path}/{key}"),
            format!("unsupported {label} \"{parsed}\""),
        );
    }
    Ok(())
}

fn space_ref_array(value: Option<&J>, path: &str) -> R<Option<Vec<String>>> {
    let Some(refs) = string_array(value, path)? else {
        return Ok(None);
    };
    for r in &refs {
        if !is_space_ref(r) {
            return fail(path, format!("\"{r}\" is not a valid space reference"));
        }
    }
    Ok(Some(refs))
}

fn by_mode_string_arrays(value: Option<&J>, path: &str) -> R<()> {
    let Some(value) = value else { return Ok(()) };
    if !value.is_record() {
        return fail(path, "must be a table");
    }
    for (mode, refs) in value.js_entries() {
        let mode_path = format!("{path}/{mode}");
        if !RUN_MODES.contains(&mode) {
            return fail(&mode_path, format!("unsupported run mode \"{mode}\""));
        }
        let raw = if refs.is_record() {
            refs.get("base")
        } else {
            Some(refs)
        };
        if refs.is_record() {
            assert_only_keys(refs, &["base"], &mode_path)?;
        }
        string_array(raw, &mode_path)?;
    }
    Ok(())
}

fn by_mode_space_refs(value: Option<&J>, path: &str) -> R<()> {
    let Some(value) = value else { return Ok(()) };
    if !value.is_record() {
        return fail(path, "must be a table");
    }
    for (mode, refs) in value.js_entries() {
        let mode_path = format!("{path}/{mode}");
        if !RUN_MODES.contains(&mode) {
            return fail(&mode_path, format!("unsupported run mode \"{mode}\""));
        }
        match refs {
            J::Arr(_) => {
                space_ref_array(Some(refs), &mode_path)?;
            }
            J::Obj(_) => {
                assert_only_keys(refs, &["base"], &mode_path)?;
                space_ref_array(refs.get("base"), &format!("{mode_path}/base"))?;
            }
            _ => {
                return fail(
                    &mode_path,
                    "must be an array of space refs or a table with base",
                );
            }
        }
    }
    Ok(())
}

fn provisioning(value: Option<&J>, path: &str) -> R<Option<Vec<(String, J)>>> {
    let Some(value) = value else { return Ok(None) };
    if !value.is_record() {
        return fail(path, "must be a table");
    }
    let mut allowed: Vec<&str> = SCALARS.iter().map(|(k, _)| *k).collect();
    allowed.extend(["claude", "codex", "default_scope_role"]);
    assert_only_keys(value, &allowed, path)?;
    let mut scalars = vec![];
    for (key, raw) in value.js_entries() {
        let key_path = format!("{path}/{key}");
        match key {
            "claude" => claude_options(raw, &key_path)?,
            "codex" => codex_options(raw, &key_path)?,
            "default_scope_role" => {
                let J::Str(raw) = raw else {
                    return fail(&key_path, "must be a string");
                };
                if let Some(error) = validate_token(raw, "role") {
                    return fail(&key_path, error);
                }
            }
            _ => {
                let boolean = SCALARS.iter().any(|(k, b)| *k == key && *b);
                if boolean {
                    if !matches!(raw, J::Bool(_)) {
                        return fail(&key_path, "must be a boolean");
                    }
                } else {
                    let J::Str(s) = raw else {
                        return fail(&key_path, "must be a string");
                    };
                    if key == "harness" && !HARNESS_IDS.contains(&s.as_str()) {
                        return fail(
                            &key_path,
                            format!(
                                "unsupported harness \"{s}\"; valid harness ids: {}",
                                HARNESS_IDS.join(", ")
                            ),
                        );
                    }
                    if key == "model" && s.contains('/') {
                        return fail(
                            &key_path,
                            format!(
                                "provider-prefixed model \"{s}\" is rejected; set model_provider and model separately"
                            ),
                        );
                    }
                    if key == "node" && s == "local" {
                        return fail(
                            &key_path,
                            "\"local\" is not a registry node id; omit node for local birth",
                        );
                    }
                    if key == "node" && !is_node_id(s) {
                        return fail(&key_path, "must be a node id matching [A-Za-z0-9._-]{1,64}");
                    }
                }
                scalars.push((key.to_owned(), raw.clone()));
            }
        }
    }
    Ok(Some(scalars))
}

fn identity(value: Option<&J>, path: &str) -> R<Option<String>> {
    let Some(value) = value else { return Ok(None) };
    if !value.is_record() {
        return fail(path, "must be a table");
    }
    assert_only_keys(value, &["display", "role", "avatar"], path)?;
    let mut role = None;
    for (key, raw) in value.js_entries() {
        let key_path = format!("{path}/{key}");
        let J::Str(raw) = raw else {
            return fail(&key_path, "must be a string");
        };
        if key == "avatar" && !super::patterns::https_image_url(raw) {
            return fail(&key_path, "must be a public HTTPS image URL");
        }
        if key == "role" {
            if let Some(error) = validate_token(raw, "role") {
                return fail(&key_path, error);
            }
            role = Some(raw.clone());
        }
    }
    Ok(role)
}

fn placement_map(value: Option<&J>, output: &mut Vec<(String, J)>, pin: bool, path: &str) -> R<()> {
    let Some(value) = value else { return Ok(()) };
    if !value.is_record() {
        return fail(path, "must be a table");
    }
    for (key, raw) in value.js_entries() {
        let key_path = format!("{path}/{key}");
        let key_ok = if pin {
            key.split_once(':').is_some_and(|(a, b)| {
                (1..=64).contains(&a.len())
                    && (1..=64).contains(&b.len())
                    && is_token_chars(a)
                    && is_token_chars(b)
            })
        } else {
            is_node_id(key)
        };
        if !key_ok {
            return fail(
                &key_path,
                if pin {
                    "must be an exact project:task scope key with token characters [A-Za-z0-9._-]"
                } else {
                    "must be an exact task name with token characters [A-Za-z0-9._-]"
                },
            );
        }
        let J::Str(node) = raw else {
            return fail(&key_path, "must be a string");
        };
        if node == "local" {
            return fail(
                &key_path,
                "\"local\" is not a registry node id; omit provisioning.node for local birth",
            );
        }
        if !is_node_id(node) {
            return fail(&key_path, "must be a node id matching [A-Za-z0-9._-]{1,64}");
        }
        match output.iter_mut().find(|(k, _)| k == key) {
            Some(slot) => slot.1 = raw.clone(),
            None => output.push((key.to_owned(), raw.clone())),
        }
    }
    Ok(())
}

fn placement(value: Option<&J>, path: &str) -> R<Option<Placement>> {
    let Some(value) = value else { return Ok(None) };
    if !value.is_record() {
        return fail(path, "must be a table");
    }
    assert_only_keys(value, &["launch", "pins", "homes"], path)?;
    let mut placement = Placement::default();
    if let Some(launch) = value.get("launch") {
        let launch = match launch {
            J::Str(l) if l == "participant-only" => l,
            _ => {
                return fail(
                    &format!("{path}/launch"),
                    "must be \"participant-only\" when set",
                );
            }
        };
        placement.launch = Some(launch.clone());
    }
    placement_map(
        value.get("pins"),
        &mut placement.pins,
        true,
        &format!("{path}/pins"),
    )?;
    placement_map(
        value.get("homes"),
        &mut placement.homes,
        false,
        &format!("{path}/homes"),
    )?;
    let homes = J::Obj(placement.homes.clone());
    let pins = J::Obj(placement.pins.clone());
    for (base, _) in homes.js_entries() {
        for suffix in ROSTER_SLOT_TOKENS {
            let member = format!("{base}-{suffix}");
            if homes.has(&member) {
                return fail(
                    &format!("{path}/homes/{member}"),
                    format!(
                        "reserved family member \"{member}\" cannot declare a home while base \"{base}\" is declared"
                    ),
                );
            }
            for (pin_key, _) in pins.js_entries() {
                let task = pin_key.split_once(':').map_or(pin_key, |(_, t)| t);
                if task == member {
                    return fail(
                        &format!("{path}/pins/{pin_key}"),
                        format!(
                            "reserved family member \"{member}\" cannot be pinned while base \"{base}\" is declared"
                        ),
                    );
                }
            }
        }
    }
    Ok(Some(placement))
}

fn claude_options(value: &J, path: &str) -> R<()> {
    if !value.is_record() {
        return fail(path, "must be a table");
    }
    assert_only_keys(
        value,
        &["model", "permission_mode", "args", "ask_user_question"],
        path,
    )?;
    optional_string(value, "model", path)?;
    optional_string(value, "permission_mode", path)?;
    if let Some(args) = value.get("args") {
        string_array(Some(args), &format!("{path}/args"))?;
    }
    if let Some(ask) = value.get("ask_user_question")
        && !matches!(ask, J::Bool(_))
    {
        return fail(&format!("{path}/ask_user_question"), "must be a boolean");
    }
    Ok(())
}

fn codex_options(value: &J, path: &str) -> R<()> {
    if !value.is_record() {
        return fail(path, "must be a table");
    }
    assert_only_keys(
        value,
        &[
            "model",
            "model_reasoning_effort",
            "model_reasoning_summary",
            "status_line",
            "approval_policy",
            "sandbox_mode",
        ],
        path,
    )?;
    optional_string(value, "model", path)?;
    optional_string(value, "model_reasoning_effort", path)?;
    optional_enum(
        value,
        "model_reasoning_summary",
        &["auto", "concise", "detailed", "none"],
        "reasoning summary mode",
        path,
    )?;
    if let Some(status_line) = value.get("status_line") {
        string_array(Some(status_line), &format!("{path}/status_line"))?;
    }
    optional_enum(
        value,
        "approval_policy",
        &["untrusted", "on-failure", "on-request", "never"],
        "approval policy",
        path,
    )?;
    optional_enum(
        value,
        "sandbox_mode",
        &["read-only", "workspace-write", "danger-full-access"],
        "sandbox mode",
        path,
    )?;
    Ok(())
}

/// The entries of a table keyed by project id, each with its path.
fn by_project<'a>(parsed: &'a J, key: &str) -> R<Vec<(String, &'a J, String)>> {
    let Some(table) = parsed.get(key) else {
        return Ok(vec![]);
    };
    if !table.is_record() {
        return fail(&format!("/{key}"), "must be a table");
    }
    let mut entries = vec![];
    for (project_id, value) in table.js_entries() {
        let path = format!("/{key}/{project_id}");
        if let Some(error) = validate_token(project_id, "projectId") {
            return fail(&path, &error);
        }
        entries.push((project_id.to_owned(), value, path));
    }
    Ok(entries)
}

/// Catalog diagnostics for the EOF-after-opening-array case. The parser remains
/// `toml::parse`; this only renders iarna's measured diagnostic after it rejects.
pub fn catalog_parse(content: &str) -> R<Profile> {
    match parse(content) {
        Err(ProfileError::Forward(reason))
            if reason.as_str() == "profile_toml_syntax"
                && content
                    .rsplit_once('=')
                    .is_some_and(|(_, value)| value.trim() == "[") =>
        {
            let lines: Vec<&str> = content.split('\n').collect();
            let row = lines.len();
            let col = content
                .rsplit('\n')
                .next()
                .map_or(0, |line| line.encode_utf16().count());
            let pos = content.encode_utf16().count() + 1;
            let mut message = format!(
                "Failed to parse TOML: Unterminated inline array at row {row}, col {}, pos {pos}:\n",
                col + 1
            );
            let width = row.to_string().len();
            for (i, line) in lines.iter().enumerate().skip(row.saturating_sub(2)) {
                let n = i + 1;
                if n == row {
                    message.push_str(&format!(
                        "{n:>width$}> {line}\n{}^\n",
                        " ".repeat(width + 2 + col)
                    ));
                } else {
                    message.push_str(&format!("{n:>width$}: {line}\n"));
                }
            }
            message.push('\n');
            Err(ProfileError::Invalid(message))
        }
        other => other,
    }
}

/// The `[placement.homes]` every agent starts from, declared once in
/// `placement-defaults.toml` at the agents root. Homes only, held to a
/// profile's own checks. An error names `file`.
pub fn parse_placement_defaults(content: &str, file: &str) -> Result<Vec<(String, J)>, String> {
    let parsed = toml::parse(content).map_err(|error| match error {
        TomlError::Unsupported(reason) => {
            format!("Invalid {file}: unsupported TOML ({})", reason.as_str())
        }
        TomlError::Unparsed | TomlError::IarnaRejects => format!("Invalid {file}: not valid TOML"),
    })?;
    let homes = || {
        assert_only_keys(&parsed, &["placement"], "")?;
        let declared = parsed.get("placement");
        if let Some(table) = declared.filter(|t| t.is_record()) {
            assert_only_keys(table, &["homes"], "/placement")?;
        }
        placement(declared, "/placement")
    };
    match homes() {
        Ok(placement) => Ok(placement.map(|p| p.homes).unwrap_or_default()),
        Err(ProfileError::Invalid(message)) => {
            let detail = message.strip_prefix(INVALID_PROFILE).unwrap_or(&message);
            Err(format!("Invalid {file}:{detail}"))
        }
        Err(ProfileError::Forward(reason)) => Err(format!("Invalid {file}: {}", reason.as_str())),
    }
}

pub fn parse(content: &str) -> R<Profile> {
    let parsed = match toml::parse(content) {
        Ok(v) => v,
        // iarna's own parse messages are not reproduced.
        Err(TomlError::Unparsed | TomlError::IarnaRejects) => {
            return Err(ProfileError::Forward(crate::reason!("profile_toml_syntax")));
        }
        Err(TomlError::Unsupported(reason)) => {
            return Err(ProfileError::Forward(
                reason.within(crate::disposition::Context::Profile),
            ));
        }
    };
    assert_only_keys(
        &parsed,
        &[
            "version",
            "operator",
            "seats",
            "placement",
            "provisioning",
            "identity",
            "priming",
            "priming_file",
            "priming_append_by_project",
            "exclude_skills_by_project",
            "instructions",
            "session",
            "spaces",
            "targets",
        ],
        "",
    )?;
    if parsed.get("version") != Some(&J::Num(4.0)) {
        return fail(
            "/version",
            "unsupported profile version; expected 4 (versions 1 through 3 are rejected without translation)",
        );
    }
    let mut profile = Profile::default();
    if let Some(v) = parsed.get("operator") {
        let J::Bool(b) = v else {
            return fail("/operator", "must be a boolean");
        };
        profile.operator = Some(*b);
    }
    if let Some(seats) = parsed.get("seats") {
        if !seats.is_record() {
            return fail("/seats", "must be a table");
        }
        assert_only_keys(seats, &["thread"], "/seats")?;
        if let Some(thread) = seats.get("thread") {
            let J::Bool(thread) = thread else {
                return fail("/seats/thread", "must be a boolean");
            };
            profile.thread_capable = *thread;
        }
    }
    profile.placement = placement(parsed.get("placement"), "/placement")?;
    profile.provisioning = provisioning(parsed.get("provisioning"), "/provisioning")?;
    profile.identity_role = identity(parsed.get("identity"), "/identity")?;
    profile.identity_display = parsed
        .get("identity")
        .and_then(|i| i.get("display"))
        .and_then(J::as_str)
        .map(str::to_owned);
    profile.identity_avatar = parsed
        .get("identity")
        .and_then(|i| i.get("avatar"))
        .and_then(J::as_str)
        .map(str::to_owned);
    for key in ["priming", "priming_file"] {
        if let Some(v) = parsed.get(key) {
            let J::Str(s) = v else {
                return fail(&format!("/{key}"), "must be a string");
            };
            if key == "priming" {
                profile.priming = Some(s.clone());
            } else {
                profile.priming_file = Some(s.clone());
            }
        }
    }
    if profile.priming.is_some() && profile.priming_file.is_some() {
        return fail("/priming_file", "cannot set both priming and priming_file");
    }
    for (project_id, value, path) in by_project(&parsed, "priming_append_by_project")? {
        let J::Str(prompt) = value else {
            return fail(&path, "must be a string");
        };
        profile
            .priming_append_by_project
            .insert(project_id, prompt.clone());
    }
    for (project_id, value, path) in by_project(&parsed, "exclude_skills_by_project")? {
        let skills = string_array(Some(value), &path)?.unwrap_or_default();
        profile
            .exclude_skills_by_project
            .insert(project_id, skills.into_iter().collect());
    }
    if let Some(instructions) = parsed.get("instructions") {
        if !instructions.is_record() {
            return fail("/instructions", "must be a table");
        }
        assert_only_keys(
            instructions,
            &["base", "modes", "template"],
            "/instructions",
        )?;
        string_array(instructions.get("base"), "/instructions/base")?;
        by_mode_string_arrays(instructions.get("modes"), "/instructions/modes")?;
    }
    if let Some(session) = parsed.get("session") {
        if !session.is_record() {
            return fail("/session", "must be a table");
        }
        assert_only_keys(
            session,
            &["additionalContext", "additionalExec", "metadata"],
            "/session",
        )?;
        if let Some(metadata) = session.get("metadata")
            && !metadata.is_record()
        {
            return fail("/session/metadata", "must be a table");
        }
        string_array(
            session.get("additionalContext"),
            "/session/additionalContext",
        )?;
        string_array(session.get("additionalExec"), "/session/additionalExec")?;
    }
    if let Some(spaces) = parsed.get("spaces") {
        if !spaces.is_record() {
            return fail("/spaces", "must be a table");
        }
        assert_only_keys(spaces, &["base", "modes"], "/spaces")?;
        space_ref_array(spaces.get("base"), "/spaces/base")?;
        by_mode_space_refs(spaces.get("modes"), "/spaces/modes")?;
    }
    if let Some(targets) = parsed.get("targets") {
        if !targets.is_record() {
            return fail("/targets", "must be a table");
        }
        for (name, raw) in targets.js_entries() {
            let target_path = format!("/targets/{name}");
            if !raw.is_record() {
                return fail(&target_path, "must be a table");
            }
            assert_only_keys(raw, &["compose"], &target_path)?;
            let compose_path = format!("{target_path}/compose");
            let compose = space_ref_array(raw.get("compose"), &compose_path)?;
            if compose.is_none_or(|c| c.is_empty()) {
                return fail(&compose_path, "must contain at least one space reference");
            }
        }
    }
    Ok(profile)
}

#[cfg(test)]
mod placement_launch {
    //! `[placement] launch`: the same profiles core/config's
    //! agent-profile-federation-policy.test.ts accepts and refuses.
    use super::{ProfileError, parse};

    fn placement(body: &str) -> String {
        format!("version = 4\n\n[placement]\n{body}\n")
    }

    fn refusal(body: &str) -> String {
        match parse(&placement(body)) {
            Err(ProfileError::Invalid(message)) => message,
            Err(ProfileError::Forward(reason)) => panic!("forwarded {}", reason.as_str()),
            Ok(_) => panic!("accepted {body:?}"),
        }
    }

    #[test]
    fn participant_only_is_accepted() {
        let Ok(profile) = parse(&placement("launch = \"participant-only\"")) else {
            panic!("refused participant-only");
        };
        let placement = profile.placement.expect("placement");
        assert_eq!(placement.launch.as_deref(), Some("participant-only"));
    }

    #[test]
    fn other_launch_values_are_refused() {
        for value in [
            "\"self-brokered\"",
            "\"hrc\"",
            "\"\"",
            "\"Participant-Only\"",
            "true",
        ] {
            assert!(
                refusal(&format!("launch = {value}")).contains("/placement/launch: "),
                "{value}"
            );
        }
    }

    #[test]
    fn launch_command_is_an_unknown_property() {
        for body in [
            "launch_command = [\"foundry\"]",
            "launch = \"participant-only\"\nlaunch_command = [\"foundry\"]",
        ] {
            assert!(
                refusal(body).contains("/placement/launch_command: unknown property"),
                "{body}"
            );
        }
    }
}
