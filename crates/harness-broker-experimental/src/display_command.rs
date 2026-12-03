use regex::{Captures, Regex};
use serde_json::Value;
use std::sync::LazyLock;

static RULES: LazyLock<Vec<(Regex, bool)>> = LazyLock::new(|| {
    let source =
        include_str!("../../../harness/harness-broker/src/runtime/display-command-rules.json");
    let file: Value = serde_json::from_str(source).expect("valid embedded display command rules");
    assert_eq!(
        file["version"], 1,
        "supported display command rules version"
    );
    file["rules"]
        .as_array()
        .expect("display command rules array")
        .iter()
        .map(|rule| {
            (
                Regex::new(rule["prefix"].as_str().expect("rule prefix"))
                    .expect("valid display command prefix"),
                rule["unquote"].as_bool().expect("rule unquote setting"),
            )
        })
        .collect()
});

static QUOTED_PART: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"'([^']*)'|"((?:[^"\\]|\\(?s:.))*)"|\\(['"])"#).unwrap());
static DOUBLE_QUOTE_ESCAPE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"\\([\n$`"\\])"#).unwrap());

pub(crate) fn strip(command: &str) -> Option<String> {
    RULES.iter().find_map(|(prefix, unquote)| {
        let end = prefix.find(command)?.end();
        let rest = command[end..].trim_end_matches([' ', '\t']);
        if !rest.starts_with(['\'', '"']) {
            return None;
        }

        let mut end = 0;
        let mut script = String::new();
        for part in QUOTED_PART.captures_iter(rest) {
            let full = part.get(0)?;
            if full.start() != end {
                return None;
            }
            end = full.end();
            if let Some(double) = part.get(2) {
                script.push_str(&DOUBLE_QUOTE_ESCAPE.replace_all(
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
