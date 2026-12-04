use regex::{Captures, Regex};
use serde_json::Value;
use std::sync::LazyLock;

// If embedded rules are invalid, keep the original command without a display override.
static RULES: LazyLock<Option<Vec<(Regex, bool)>>> = LazyLock::new(|| {
    let source =
        include_str!("../../../harness/harness-broker/src/runtime/display-command-rules.json");
    let file: Value = serde_json::from_str(source).ok()?;
    if file["version"] != 1 {
        return None;
    }
    file["rules"]
        .as_array()?
        .iter()
        .map(|rule| {
            Some((
                Regex::new(rule["prefix"].as_str()?).ok()?,
                rule["unquote"].as_bool()?,
            ))
        })
        .collect()
});

static QUOTED_PART: LazyLock<Result<Regex, regex::Error>> =
    LazyLock::new(|| Regex::new(r#"'([^']*)'|"((?:[^"\\]|\\(?s:.))*)"|\\(['"])"#));
static DOUBLE_QUOTE_ESCAPE: LazyLock<Result<Regex, regex::Error>> =
    LazyLock::new(|| Regex::new(r#"\\([\n$`"\\])"#));

pub(crate) fn strip(command: &str) -> Option<String> {
    let quoted_part = QUOTED_PART.as_ref().ok()?;
    let double_quote_escape = DOUBLE_QUOTE_ESCAPE.as_ref().ok()?;
    RULES.as_ref()?.iter().find_map(|(prefix, unquote)| {
        let end = prefix.find(command)?.end();
        let rest = command[end..].trim_end_matches([' ', '\t']);
        if !rest.starts_with(['\'', '"']) {
            return None;
        }

        let mut end = 0;
        let mut script = String::new();
        for part in quoted_part.captures_iter(rest) {
            let full = part.get(0)?;
            if full.start() != end {
                return None;
            }
            end = full.end();
            if let Some(double) = part.get(2) {
                script.push_str(&double_quote_escape.replace_all(
                    double.as_str(),
                    |m: &Captures| {
                        if &m[1] == "\n" {
                            String::new()
                        } else {
                            m[1].to_owned()
                        }
                    },
                ));
            } else {
                script.push_str(part.get(1).or_else(|| part.get(3))?.as_str());
            }
        }
        if end != rest.len() {
            return None;
        }
        Some(if *unquote { script } else { rest.to_owned() })
    })
}
