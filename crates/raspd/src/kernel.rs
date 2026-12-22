//! aspd's observation and inspection mount, composed from the lattice parts.
//! The aspc path only records observations; all kernel work runs on its own
//! threads. raspd owns signals and may keep serving after this surface stops.
use crate::compile::inspect::authority;
use crate::json::J;
use crate::logs::Log;
use crate::reads::homedir;
use aspd_domain::declarations::{
    self, CATALOG_INSPECTION, INSPECT_SELECTION, INSPECTION_TIMEOUT_SECS,
};
use aspd_domain::{BINDING, DOCUMENT, OPERATION, Observations, PROVIDER, observations::Observer};
use cardo_app::Long;
use cardo_app::parts::{
    self, Args, Durability, Failure, GraphSpec, Health, Limits, Lock, Logger, Openings, Paths,
    Record, Setup, Start,
};
use cardo_core::{CoreRules, Format};
use crossbeam_channel::{Sender, bounded};
use serde_json::json;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const WAKE_POLL: Duration = Duration::from_millis(250);

pub struct Kernel {
    stop: Sender<()>,
    served: JoinHandle<Result<(), String>>,
}

impl Kernel {
    /// Called on tokio's blocking pool during aspd's signal-driven retire.
    pub fn stop_and_join(self) -> Result<(), String> {
        let _ = self.stop.try_send(());
        self.served
            .join()
            .map_err(|_| "the kernel thread panicked".to_string())?
    }
}

/// The kernel root when no `--kernel-root` is given: `CARDO_ROOT`, then
/// `~/praesidium/var`, where every praesidium kernel registers. Cardo's own
/// default is a per-user data directory nobody here reads.
pub fn default_root() -> PathBuf {
    match std::env::var_os("CARDO_ROOT") {
        Some(root) if !root.is_empty() => root.into(),
        _ => PathBuf::from(homedir()).join("praesidium/var"),
    }
}

pub fn start(
    observations: Arc<Observations>,
    args: Args,
    watchdog: Duration,
    authority: Arc<authority::Authority>,
    request_log: Log,
) -> Result<Kernel, String> {
    let runtime = tokio::runtime::Handle::try_current().map_err(|e| e.to_string())?;
    let paths = Paths::new("aspd", &args);
    let mount = parts::mount("aspd", args.instance.as_deref());
    // Different socket paths can still name the same registry record.
    let mount_lock = Lock::acquire(&paths.record)
        .map_err(|e| format!("lock Cardo mount {mount}: {e}; use --kernel-root or --kernel-instance for a separate mount"))?;
    // Releases predating the mount lock can still own a live record.
    if Record::read(&paths.record).is_ok_and(|record| record.is_live()) {
        return Err(format!(
            "Cardo mount {mount} is already serving; use --kernel-root or --kernel-instance for a separate mount"
        ));
    }
    let socket_lock = Lock::acquire(&paths.socket).map_err(|e| e.to_string())?;
    let log = Logger::open(&paths.log, &mount).map_err(|e| e.to_string())?;
    let logger = log.clone();
    cardo_runtime::perf::configure_slow_runs(
        Duration::from_millis(250),
        Duration::from_millis(100),
        Some(Arc::new(move |line| logger.raw(line))),
    );
    let mut record = Record::new(
        "aspd",
        args.instance.clone(),
        paths.socket.clone(),
        vec![],
        vec![],
        Start {
            by: args.started_by,
            argv: std::env::args().collect(),
            cwd: std::env::current_dir().map_err(|e| e.to_string())?,
        },
    );
    record.write(&paths.record).map_err(|e| e.to_string())?;
    let fail = |record: &mut Record, error: String| {
        *record = record.clone().failed(
            &Failure::new(
                "kernel_start_failed",
                error.clone(),
                "read the kernel log and repair the named start failure",
            ),
            paths.log.clone(),
        );
        let _ = record.write(&paths.record);
        log.error("kernel.start_failed", json!({"error": error}));
        error
    };
    let mut openings = Openings::with_rules(|| CoreRules, aspd_domain::decode_edits);
    openings.stop_unsupported(
        "aspd is a launchd service; stop it with `just aspd-stop <namespace>` on its node",
    );
    openings.provider_json(declarations::declarations());
    // The inspection handlers log their own L3 line, so they keep the
    // envelope's raw `client` and `caller`; other ops admit no caller.
    openings.caller(|request| match request.envelope["op"].as_str() {
        Some(CATALOG_INSPECTION | INSPECT_SELECTION) => Some(
            ["client", "caller"]
                .into_iter()
                .filter_map(|key| Some((key.to_owned(), request.envelope.get(key)?.clone())))
                .collect::<serde_json::Map<_, _>>()
                .into(),
        ),
        _ => None,
    });
    for (name, method) in [
        (CATALOG_INSPECTION, authority::CATALOG),
        (INSPECT_SELECTION, authority::INSPECT),
    ] {
        let authority = authority.clone();
        let request_log = request_log.clone();
        let declaration = serde_json::from_value(declarations::inspection_operation(name))
            .map_err(|e| fail(&mut record, e.to_string()))?;
        openings.handler(
            Long::new(
                declaration,
                Duration::from_secs(INSPECTION_TIMEOUT_SECS),
                move |call| {
                    let started = Instant::now();
                    let params = crate::json::parse(call.args.to_string().as_bytes());
                    let result = authority.call(method, params.as_ref(), |phase| {
                        if call.cancel.is_cancelled() {
                            return Err(authority::Error {
                                code: "cancelled",
                                status: 499,
                                message: "The inspection was cancelled".into(),
                                issues: vec![],
                            });
                        }
                        call.progress(json!({"phase": phase}));
                        Ok(())
                    });
                    let envelope = call
                        .caller
                        .as_ref()
                        .and_then(|v| crate::json::parse(v.to_string().as_bytes()));
                    let source = crate::protocol::RequestSource::from_envelope(
                        envelope.as_ref().and_then(|e| e.get("client")),
                        envelope.as_ref().and_then(|e| e.get("caller")),
                    );
                    let mut data = vec![
                        ("listener".into(), J::str("aspd")),
                        ("op".into(), J::str(name)),
                        ("client".into(), J::str(&source.client)),
                        ("caller".into(), J::str(&source.caller)),
                        ("servedBy".into(), J::str("native")),
                        (
                            "durationMs".into(),
                            J::Num(started.elapsed().as_secs_f64() * 1000.0),
                        ),
                        (
                            "outcome".into(),
                            J::str(result.as_ref().err().map_or("ok", |e| e.code)),
                        ),
                    ];
                    data.extend(
                        [("principalRef", &source.principal_ref), ("via", &source.via)]
                            .into_iter()
                            .filter_map(|(key, value)| {
                                value
                                    .as_deref()
                                    .map(|v| (key.into(), J::str(crate::protocol::clip(v))))
                            }),
                    );
                    request_log.event("info", "rpc", "rpc.request", data);
                    match result {
                        Ok(value) => serde_json::from_str(&value.to_json()).map_err(|_| {
                            Failure::new(
                                "AGENT_INSPECTION_PRODUCER_FAILURE",
                                "The inspection produced an invalid DTO",
                                "Retry the inspection.",
                            )
                        }),
                        Err(error) => {
                            let mut details = json!({"status": error.status});
                            if !error.issues.is_empty() {
                                details["issues"] = serde_json::from_str(
                                    &J::Arr(error.issues).to_json(),
                                )
                                .map_err(|_| {
                                    Failure::new(
                                        "AGENT_INSPECTION_PRODUCER_FAILURE",
                                        "The inspection produced invalid issues",
                                        "Retry the inspection.",
                                    )
                                })?;
                            }
                            Err(Failure::new(
                                error.code,
                                error.message,
                                "Check the inspection request and retry.",
                            )
                            .with_details(details))
                        }
                    }
                },
            )
            .into(),
        );
    }
    openings.graph(
        GraphSpec::new(DOCUMENT, Format::new("aspd", 1))
            .durability(Durability::None)
            .rebuildable(true),
    );
    openings.limits(Limits {
        poll_millis: 10,
        worker_call: Duration::from_secs(10),
        ..Default::default()
    });
    let provider = observations.clone();
    let (wake_tx, wake_rx) = bounded(1);
    openings.compose(move |adapter| {
        adapter.in_process_worker(PROVIDER, move || Box::new(Observer(provider.clone())));
        let _ = wake_tx.send(adapter.ingest_waker());
    });
    let kernel = parts::Kernel::start(
        openings,
        Setup {
            mount,
            owner: "aspd".into(),
            graphs: paths.graphs.clone(),
            socket: Some(paths.socket.clone()),
        },
        Health::default(),
    )
    .map_err(|e| fail(&mut record, e.to_string()))?;
    kernel.log_dirs(log.clone());
    let client = match kernel.client() {
        Some(client) => client,
        None => {
            let _ = kernel.shutdown();
            return Err(fail(
                &mut record,
                "kernel has no single-owner client".into(),
            ));
        }
    };
    if let Err(error) = parts::send(
        &client,
        "ingest.attach",
        json!({"document_id": DOCUMENT,
        "binding": BINDING, "operation": OPERATION, "config": {}, "interval_ms": 60000}),
    ) {
        let _ = kernel.shutdown();
        return Err(fail(&mut record, format!("ingest.attach: {error:?}")));
    }
    let wire = match kernel.bind(&paths.socket) {
        Ok(wire) => wire,
        Err(error) => {
            let _ = kernel.shutdown();
            return Err(fail(&mut record, error.to_string()));
        }
    };
    {
        record = record.serving(client.host_incarnation());
        record.graphs = kernel.graphs();
        record.graph_locations = kernel.graph_locations();
        if let Err(error) = record.write(&paths.record) {
            wire.stop();
            let _ = wire.join();
            let _ = kernel.shutdown();
            return Err(fail(&mut record, error.to_string()));
        }
        kernel.set_status(json!({"record": record.to_json()}));
    }
    let waker = wake_rx
        .recv()
        .map_err(|e| fail(&mut record, e.to_string()))?;
    let record = Arc::new(Mutex::new(record));
    let held = record.clone();
    let dirs_log = log.clone();
    let record_path = paths.record.clone();
    kernel.on_dirs(move |dirs| {
        let mut record = match held.lock() {
            Ok(record) => record,
            Err(error) => {
                dirs_log.error("kernel.record_failed", json!({"error": error.to_string()}));
                return false;
            }
        };
        record.dirs = dirs;
        record.write(&record_path).is_ok()
    });
    let ended = wire.ended();
    let (stop, stopping) = bounded(1);
    // This is the wake thread as well as the lifecycle supervisor. It
    // never shares execution with aspc and wakes the same ingest binding.
    let served = std::thread::Builder::new()
        .name("raspd-kernel-wake".into())
        .spawn(move || {
            loop {
                crossbeam_channel::select! {
                    recv(stopping) -> _ => break,
                    recv(ended) -> _ => break,
                    default(WAKE_POLL) => {
                        if observations.take_dirty() && !waker.wake(DOCUMENT, BINDING) { break; }
                    }
                }
            }
            let (done, finished) = bounded(1);
            // Keep both locks until teardown actually ends, including
            // after a watchdog timeout. Never terminate the aspd process here.
            runtime.spawn_blocking(move || {
                let _locks = (mount_lock, socket_lock);
                wire.stop();
                let wire_result = wire.join().map_err(|e| e.to_string());
                let owner_result = kernel.shutdown().map_err(|e| e.to_string());
                let mut result = wire_result.and(owner_result).and_then(|()| {
                    std::fs::remove_file(&paths.record)
                        .map_err(|e| format!("remove registry record: {e}"))
                });
                if let Err(error) = &result {
                    match record.lock() {
                        Ok(mut record) => {
                            *record = record.clone().failed(
                                &Failure::new(
                                    "kernel_teardown_failed",
                                    error.clone(),
                                    "read the kernel log before starting aspd again",
                                ),
                                paths.log.clone(),
                            );
                            let _ = record.write(&paths.record);
                        }
                        Err(poison) => {
                            result = Err(format!(
                                "{error}; kernel registry record poisoned: {poison}"
                            ));
                        }
                    }
                    log.error(
                        "kernel.teardown_failed",
                        json!({"error": result.as_ref().err()}),
                    );
                } else {
                    log.info("kernel.stopped", json!({}));
                }
                let _ = done.send(result);
            });
            finished
                .recv_timeout(watchdog)
                .map_err(|e| format!("kernel teardown watchdog: {e}"))?
        })
        .map_err(|e| e.to_string())?;
    Ok(Kernel { stop, served })
}
