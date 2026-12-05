//! Byte attribution for ASP-prepared startup text. Paths and rendered text
//! stay in the compiler. Only counts and stable identifiers leave this module.
use super::prompt::zones::{RenderedSection, SECTION_SEPARATOR};
use super::util::js_space;
use crate::json::J;
use crate::reads::patterns::validate_token;

pub(super) fn utf8_bytes(text: &str) -> usize {
    text.len()
        - text
            .chars()
            .filter(|&c| crate::json::lone_surrogate(c).is_some())
            .count()
}

#[derive(Default)]
pub(super) struct PromptSize {
    pub agent: String,
    pub project: Option<String>,
    pub resume: bool,
    pub caller_bytes: usize,
    sections: Vec<(&'static str, &'static str, usize, usize)>,
}

impl PromptSize {
    pub fn add(&mut self, surface: &'static str, name: &'static str, ordinal: usize, bytes: usize) {
        if bytes > 0 {
            self.sections.push((surface, name, ordinal, bytes));
        }
    }

    pub fn zone<'a>(
        &mut self,
        surface: &'static str,
        sections: impl Iterator<Item = &'a RenderedSection>,
        trim: Option<&str>,
        raw: bool,
    ) -> usize {
        let mut rows = vec![];
        for section in sections {
            if !rows.is_empty() {
                let separator = if section.zone == "prompt" {
                    "prompt-separator"
                } else {
                    "reminder-separator"
                };
                rows.push((separator, section.ordinal, SECTION_SEPARATOR.len()));
            }
            rows.push((
                section.zone,
                section.ordinal,
                if raw {
                    section.raw_bytes
                } else {
                    section.bytes
                },
            ));
        }
        if let Some(text) = trim {
            let measure = |text: &str| if raw { text.len() } else { utf8_bytes(text) };
            let left = text.trim_start_matches(js_space);
            let mut start = measure(text) - measure(left);
            let mut end = measure(left) - measure(left.trim_end_matches(js_space));
            for (_, _, bytes) in &mut rows {
                let removed = start.min(*bytes);
                *bytes -= removed;
                start -= removed;
                if start == 0 {
                    break;
                }
            }
            for (_, _, bytes) in rows.iter_mut().rev() {
                let removed = end.min(*bytes);
                *bytes -= removed;
                end -= removed;
                if end == 0 {
                    break;
                }
            }
        }
        let mut total = 0;
        for (name, ordinal, bytes) in rows {
            self.add(surface, name, ordinal, bytes);
            total += bytes;
        }
        total
    }

    pub fn event(self, result: &J, release_id: &str) -> Option<Vec<(String, J)>> {
        if result.get("ok") != Some(&J::Bool(true)) {
            return None;
        }
        let plan = result.get("plan")?;
        let public_id = |id: &str| validate_token(id, "id").is_none().then(|| J::str(id));
        let number = |n: usize| J::Num(n as f64);
        let agent_id = public_id(&self.agent)
            .or_else(|| public_id(plan.get("agent")?.get("id")?.as_str()?))
            .unwrap_or_else(|| J::str("unknown"));
        let total = self.sections.iter().map(|row| row.3).sum();
        let mut data = vec![
            ("schemaVersion", J::str("asp-compiled-prompt-size/v1")),
            ("agentId", agent_id),
            (
                "projectId",
                self.project
                    .as_deref()
                    .and_then(public_id)
                    .unwrap_or(J::Null),
            ),
            ("harness", plan.get("selection")?.get("harness")?.clone()),
            ("driver", plan.get("execution")?.get("driver")?.clone()),
            ("compileId", plan.get("compileId")?.clone()),
            ("releaseId", J::str(release_id)),
            ("producer", J::str("raspd")),
            (
                "continuation",
                J::str(if self.resume { "resume" } else { "fresh" }),
            ),
            ("totalBytes", number(total)),
            ("callerInputBytes", number(self.caller_bytes)),
            (
                "sections",
                J::Arr(
                    self.sections
                        .into_iter()
                        .map(|(surface, name, ordinal, bytes)| {
                            J::obj([
                                ("surface", J::str(surface)),
                                ("name", J::str(name)),
                                ("ordinal", number(ordinal)),
                                ("bytes", number(bytes)),
                            ])
                        })
                        .collect(),
                ),
            ),
        ];
        if let Some(mode) = plan.get("placement").and_then(|p| p.get("runMode")) {
            data.push(("runMode", mode.clone()));
        }
        Some(
            data.into_iter()
                .map(|(key, value)| (key.into(), value))
                .collect(),
        )
    }
}

pub(super) struct LaunchBytes {
    prime: usize,
    caller: usize,
    prime_end: usize,
    caller_start: usize,
}

impl LaunchBytes {
    pub fn new(text: &str, prime_end: usize, caller_start: usize) -> Self {
        Self {
            prime: utf8_bytes(&text[..prime_end]),
            caller: utf8_bytes(&text[caller_start..]),
            prime_end,
            caller_start,
        }
    }

    pub fn replace(&mut self, text: &str, start: usize, end: usize, replacement: &str) {
        if start < self.prime_end {
            self.prime -= utf8_bytes(&text[start..end.min(self.prime_end)]);
        }
        if end > self.caller_start {
            self.caller -= utf8_bytes(&text[start.max(self.caller_start)..end]);
            self.caller += utf8_bytes(replacement);
        } else {
            self.prime += utf8_bytes(replacement);
        }
    }

    pub fn record(self, prompt_size: &mut PromptSize) {
        prompt_size.add("launch", "priming", 0, self.prime);
        prompt_size.caller_bytes = self.caller;
    }
}
