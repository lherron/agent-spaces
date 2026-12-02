//! The wrkq-backed, cwd-independent part of HRC's project-root rule.
use crate::json::J;
use crate::logs::Log;
use crate::reads::jspath;
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::runtime::Handle;
use tokio::sync::Mutex;

pub const DEFAULT_ENDPOINT: &str = "http://mini:7171/v1/rpc";
const TTL: Duration = Duration::from_secs(30);
const RETRY: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
struct Project {
    id: String,
    slug: String,
    path: String,
    root: Option<String>,
    short: Option<String>,
}

impl Project {
    fn matches(&self, id: &str) -> bool {
        self.id == id || self.slug == id || self.path == id || self.short.as_deref() == Some(id)
    }
}

#[derive(Deserialize)]
struct Page {
    items: Vec<Project>,
    next_cursor: Option<String>,
}

#[derive(Default)]
struct Cache {
    projects: Arc<Vec<Project>>,
    refresh_at: Option<Instant>,
}

pub(super) struct Registry {
    home: PathBuf,
    endpoint: reqwest::Url,
    client: reqwest::Client,
    runtime: Handle,
    cache: Mutex<Cache>,
    log: Log,
}

impl Registry {
    pub(super) fn new(endpoint: reqwest::Url, log: Log) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(concat!("raspd/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self {
            home: PathBuf::from(crate::reads::homedir()),
            endpoint,
            client,
            runtime: Handle::current(),
            cache: Mutex::default(),
            log,
        })
    }

    pub(super) fn resolve(&self, id: &str) -> Option<String> {
        let projects = self.runtime.block_on(self.projects());
        let entry = projects.iter().find(|project| project.matches(id));
        // As in HRC, an explicit registered root must itself be canonical.
        let (source, resolved) = match entry
            .and_then(|entry| entry.root.as_deref())
            .filter(|root| !root.is_empty())
        {
            Some(root) => {
                let path = if root == "~" {
                    self.home.clone()
                } else if let Some(rest) = root.strip_prefix("~/") {
                    self.home.join(rest)
                } else {
                    PathBuf::from(root)
                };
                ("wrkq-registry", canonical_checkout(&path))
            }
            None => {
                let search = self.home.join("praesidium");
                let scanned = canonical_checkout(&search.join(id)).or_else(|| {
                    let alternate = Path::new(&entry?.path);
                    alternate
                        .components()
                        .all(|part| matches!(part, std::path::Component::Normal(_)))
                        .then(|| canonical_checkout(&search.join(alternate)))
                        .flatten()
                });
                ("marker-scan", scanned)
            }
        };
        self.log.event(
            "info",
            "inspection",
            "inspection.project_root",
            vec![
                ("projectId".into(), J::str(id)),
                ("source".into(), J::str(source)),
                (
                    "root".into(),
                    resolved.as_ref().map(J::str).unwrap_or(J::Null),
                ),
            ],
        );
        resolved
    }

    async fn projects(&self) -> Arc<Vec<Project>> {
        let mut cache = self.cache.lock().await;
        if cache.refresh_at.is_some_and(|at| Instant::now() < at) {
            return cache.projects.clone();
        }
        let failure = match tokio::time::timeout(REQUEST_TIMEOUT, self.fetch()).await {
            Ok(Ok(projects)) if !projects.is_empty() => {
                cache.projects = Arc::new(projects);
                cache.refresh_at = Some(Instant::now() + TTL);
                return cache.projects.clone();
            }
            Ok(Ok(_)) => "empty project list".into(),
            Ok(Err(error)) => error,
            Err(_) => "project list timed out".into(),
        };
        cache.refresh_at = Some(Instant::now() + RETRY);
        self.log.event(
            "warn",
            "inspection",
            "project_registry.read_failed",
            vec![
                ("error".into(), J::str(failure)),
                ("cachedProjects".into(), J::Num(cache.projects.len() as f64)),
            ],
        );
        cache.projects.clone()
    }

    async fn fetch(&self) -> Result<Vec<Project>, String> {
        let token = tokio::fs::read_to_string(self.home.join(".config/wrkq/node-token"))
            .await
            .map_err(|e| format!("read wrkq node token: {e}"))?;
        let token = token.trim();
        if token.is_empty() {
            return Err("wrkq node token is empty".into());
        }
        let mut projects = Vec::new();
        let mut params = json!({});
        for id in 1..=100 {
            let response: Value = self
                .client
                .post(self.endpoint.clone())
                .bearer_auth(token)
                .json(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "caller": "raspd",
                    "method": "wrkq.project.listView",
                    "params": params,
                }))
                .send()
                .await
                .and_then(reqwest::Response::error_for_status)
                .map_err(|e| e.without_url().to_string())?
                .json()
                .await
                .map_err(|e| e.without_url().to_string())?;
            if response["jsonrpc"] != "2.0"
                || response["id"] != id
                || response.get("error").is_some()
            {
                return Err("wrkq returned an unsuccessful project registry response".into());
            }
            let page: Page = serde_json::from_value(response["result"].clone())
                .map_err(|e| format!("invalid project registry page: {e}"))?;
            projects.extend(page.items);
            match page.next_cursor.filter(|cursor| !cursor.is_empty()) {
                Some(cursor) => params = json!({"cursor": cursor}),
                None => return Ok(projects),
            }
        }
        Err("wrkq project registry did not finish paging".into())
    }
}

fn canonical_checkout(path: &Path) -> Option<String> {
    let absolute = path.to_str().filter(|_| path.is_absolute())?;
    let normalized = jspath::normalize(absolute);
    Path::new(&normalized)
        .join(".git")
        .is_dir()
        .then_some(normalized)
}
