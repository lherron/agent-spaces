//! Claude hook and provider JSONL evidence, independent of Codex RPC state.
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::{File, OpenOptions},
    io::{self, BufRead, BufReader, Seek, SeekFrom, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{events::Event, protocol::VERSION};

pub struct Claude {
    pub host: crate::claude_host::Host,
    pub pending: Option<Pending>,
    pub structured: Option<Structured>,
    pub permissions: HashMap<String, Value>,
    pub question: bool,
    pub api_error: bool,
    pub counter: u64,
    pub assistant: Option<Assistant>,
    pub tools: HashMap<String, String>,
    pub messages: HashSet<String>,
    pub seen: HashSet<String>,
    pub evidence: Evidence,
    pub context: Option<(Value, Option<String>)>,
    pub absorbed_prompt: Option<String>,
    pub native_queue: VecDeque<String>,
    pub dequeued: VecDeque<String>,
}

impl Claude {
    pub fn new(
        host: crate::claude_host::Host,
        directory: Option<&str>,
        driver: &str,
    ) -> io::Result<Self> {
        Ok(Self {
            host,
            pending: None,
            structured: None,
            permissions: HashMap::new(),
            question: false,
            api_error: false,
            counter: 0,
            assistant: None,
            tools: HashMap::new(),
            messages: HashSet::new(),
            seen: HashSet::new(),
            evidence: Evidence::new(directory, driver)?,
            context: None,
            absorbed_prompt: None,
            native_queue: VecDeque::new(),
            dequeued: VecDeque::new(),
        })
    }

    pub fn blocked(&self) -> bool {
        !self.permissions.is_empty() || self.question
    }
}

pub struct Pending {
    pub id: String,
    pub body: String,
    pub prompt: String,
    pub own: bool,
    pub written: bool,
    pub structured: Option<Structured>,
}

impl Pending {
    pub fn matches(&self, content: &str) -> bool {
        self.written && !self.prompt.is_empty() && content.contains(self.prompt.trim())
    }
}

pub struct Assistant {
    pub id: String,
    pub text: String,
    pub provenance: Value,
}

pub struct Structured {
    validator: jsonschema::Validator,
    pub attempts: u32,
}

impl Structured {
    pub fn new(schema: &Value) -> Result<Self, String> {
        let validator = jsonschema::options()
            .with_draft(jsonschema::Draft::Draft7)
            .build(schema)
            .map_err(|error| error.to_string())?;
        Ok(Self {
            validator,
            attempts: 0,
        })
    }

    pub fn validate(&self, text: &str) -> Result<String, String> {
        let text = text.trim();
        let candidate = serde_json::from_str::<Value>(text)
            .ok()
            .or_else(|| {
                if let Some(fenced) = text.strip_prefix("```").and_then(|s| s.strip_suffix("```")) {
                    let fenced = fenced
                        .get(..4)
                        .filter(|tag| tag.eq_ignore_ascii_case("json"))
                        .map_or(fenced, |_| &fenced[4..]);
                    return serde_json::from_str(fenced.trim()).ok();
                }
                text.char_indices()
                    .filter(|(_, ch)| matches!(ch, '{' | '['))
                    .find_map(|(index, _)| serde_json::from_str(&text[index..]).ok())
            })
            .ok_or_else(|| "must be valid JSON matching schema".to_owned())?;
        let errors: Vec<_> = self
            .validator
            .iter_errors(&candidate)
            .map(|error| format!("{} {}", error.instance_path(), error))
            .collect();
        if !errors.is_empty() {
            return Err(errors.join("; "));
        }
        Ok(candidate.to_string())
    }
}

pub struct Evidence {
    transcript: File,
    hooks: File,
    epoch: String,
    seq: u64,
    native: Option<PathBuf>,
    offset: u64,
    driver: String,
}

impl Evidence {
    fn new(directory: Option<&str>, driver: &str) -> io::Result<Self> {
        let epoch = Uuid::new_v4().simple().to_string();
        let dir = directory.map_or_else(|| Ok(std::env::temp_dir()), std::path::absolute)?;
        std::fs::create_dir_all(&dir)?;
        let path = dir.join(format!("rust-claude-{epoch}.provider-transcript.jsonl"));
        let open = |path: &Path| {
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)
        };
        let transcript = open(&path)?;
        let hooks = open(&path.with_extension("hooks.jsonl"))?;
        Ok(Self {
            transcript,
            hooks,
            epoch,
            seq: 0,
            native: None,
            offset: 0,
            driver: driver.to_owned(),
        })
    }

    pub fn select(&mut self, path: &str, resume: bool) -> io::Result<()> {
        let path = PathBuf::from(path);
        if !path.is_absolute() {
            return Err(io::Error::other("Claude transcript path must be absolute"));
        }
        if self.native.as_ref() != Some(&path) {
            self.offset = if resume { path.metadata()?.len() } else { 0 };
            self.native = Some(path);
        }
        Ok(())
    }

    pub fn read(&mut self) -> io::Result<Vec<(Value, Value)>> {
        let Some(path) = &self.native else {
            return Ok(Vec::new());
        };
        let file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let mut reader = BufReader::new(file);
        reader.seek(SeekFrom::Start(self.offset))?;
        let mut records = Vec::new();
        let mut line = Vec::new();
        while reader.read_until(b'\n', &mut line)? != 0 && line.ends_with(b"\n") {
            self.offset += line.len() as u64;
            let bytes = &line[..line.len() - 1];
            self.transcript.write_all(&line)?;
            self.transcript.sync_data()?;
            if let Ok(raw) = serde_json::from_slice::<Value>(bytes) {
                let raw_type = raw["type"].as_str().unwrap_or("unknown");
                let provenance = self.provenance("provider-jsonl", raw_type, bytes);
                records.push((raw, provenance));
            }
            line.clear();
        }
        Ok(records)
    }

    pub fn hook(&mut self, envelope: &Value, raw_type: &str) -> io::Result<Value> {
        let raw = serde_json::to_vec(envelope)?;
        self.hooks.write_all(&raw)?;
        self.hooks.write_all(b"\n")?;
        self.hooks.sync_data()?;
        Ok(self.provenance("hook", raw_type, &raw))
    }

    fn provenance(&mut self, source: &str, raw_type: &str, raw: &[u8]) -> Value {
        self.seq += 1;
        json!({
            "sourceKind":source, "sourceEpoch":format!("ep_{}",self.epoch),
            "rawRecordId":format!("raw_{:06}",self.seq),
            "sourceCursor":{"nativeSequence":self.seq.to_string()},
            "nativeType":raw_type, "rawSha256":format!("{:x}",Sha256::digest(raw)),
            "normalizer":{"name":self.driver,"version":VERSION}
        })
    }
}

pub fn event(kind: &'static str, payload: Value, provenance: &Value) -> Event {
    let native_type = provenance["nativeType"].as_str().unwrap_or("unknown");
    let raw_type = if provenance["sourceKind"] == "provider-jsonl" {
        format!("transcript.{native_type}")
    } else {
        native_type.to_owned()
    };
    Event::new(kind, payload)
        .field(
            "driver",
            json!({"kind":provenance["normalizer"]["name"],"rawType":raw_type}),
        )
        .field("provenance", provenance.clone())
}

/// Whether a prompt holds words beyond the broker's own body. A delivery that
/// lands while someone is typing reaches Claude joined to their draft; the paste
/// wrapper and image markers are Claude's, not theirs.
pub fn holds_more_than(prompt: &str, body: &str) -> bool {
    static MARKERS: LazyLock<Result<Regex, regex::Error>> =
        LazyLock::new(|| Regex::new(r"</?pasted_content[^>]*>|\[Image #\d+\]"));
    let rest = prompt.replacen(body, "", 1);
    MARKERS
        .as_ref()
        .is_ok_and(|markers| !markers.replace_all(&rest, "").trim().is_empty())
}

/// The words of a human message: its text, or `[Image]` when it is only images.
/// Claude's hook and queue rows carry an empty string for that one.
pub fn human_text(value: &Value) -> String {
    let text = text(value);
    let image = value.as_str() == Some("")
        || value
            .as_array()
            .is_some_and(|blocks| blocks.iter().any(|block| block["type"] == "image"));
    if text.trim().is_empty() && image {
        "[Image]".into()
    } else {
        text
    }
}

pub fn text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter_map(|block| block["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}
