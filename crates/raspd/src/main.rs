//! `raspd`: aspd's Rust front door (docs/aspd.md).
//!
//! raspd binds the node's public aspd socket. It answers `aspc.hello`,
//! `health`, `version`, `surface`, the reads and the compiles itself. With
//! `--upstream` (fronted mode) it relays every other request, verbatim, to
//! Bun aspd on that private socket in the same namespace. Without it (sole
//! mode, T-13018) there is no Bun: every forward is answered from the
//! disposition table (`disposition`). It logs every request it receives to
//! its own files and serves a cardo kernel on its own
//! socket.
//!
//!     raspd serve --socket <abs> [--upstream <abs>] [--log <abs>]
//!                 [--kernel-socket <abs>] [--release-root <dir>]
//!                 [--metrics-dir <abs>]
//!
//! `--metrics-dir` puts the usage rows somewhere other than the release's
//! var root without touching the environment, which compiles hash (a raspd
//! compared against a node's own Bun aspd, T-11932).
/// A forward reason, checked at compile time against its row in
/// `crates/raspd/dispositions.json` (see `disposition`).
#[macro_export]
macro_rules! reason {
    ($name:literal) => {{
        const _: () = assert!(
            $crate::disposition::known($name),
            concat!(
                "forward reason \"",
                $name,
                "\" has no row in crates/raspd/dispositions.json"
            )
        );
        $crate::disposition::Reason::checked($name)
    }};
}

mod compile;
mod disposition;
mod json;
mod kernel;
mod logs;
mod metrics;
mod native;
mod protocol;
mod reads;
mod release;
mod server;
mod socket;

use aspd_domain::{Observations, ServiceInfo};
use compile::inspect::authority;
use json::J;
use logs::{Log, now_iso};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

const USAGE: &str = "raspd serve --socket <absolute-path> [--upstream <absolute-path>] [--log <absolute-path>] [--kernel-socket <absolute-path>] [--kernel-root <absolute-path>] [--kernel-instance <name>] [--release-root <dir>] [--metrics-dir <absolute-path>] [--wrkq-endpoint <http-url>]";
/// Bun's own retire bound (launchd ExitTimeOut is 180 s).
const RETIRE_LIMIT: Duration = Duration::from_secs(175);

struct Options {
    #[cfg(windows)]
    stop_on_stdin_eof: bool,
    socket: PathBuf,
    /// Bun aspd behind raspd; absent is sole mode.
    upstream: Option<PathBuf>,
    log: Option<PathBuf>,
    kernel_socket: PathBuf,
    kernel_root: Option<PathBuf>,
    kernel_instance: Option<String>,
    release_root: Option<PathBuf>,
    metrics_dir: Option<PathBuf>,
    wrkq_endpoint: reqwest::Url,
}

/// A supervised daemon: even a refused invocation is an L2 line on stderr.
fn refuse_usage(args: &[String]) -> ! {
    eprintln!(
        "{}",
        logs::line(
            "error",
            "raspd",
            "raspd.usage",
            vec![
                ("usage".into(), J::str(USAGE)),
                ("args".into(), J::Arr(args.iter().map(J::str).collect())),
            ],
        )
    );
    std::process::exit(1);
}

fn parse(args: &[String]) -> Options {
    let Some((command, rest)) = args.split_first() else {
        refuse_usage(args)
    };
    if command != "serve" {
        refuse_usage(args);
    }
    #[cfg(windows)]
    let mut stop_on_stdin_eof = false;
    let mut socket = None;
    let mut upstream = None;
    let mut log = None;
    let mut kernel_socket = None;
    let mut kernel_root = None;
    let mut kernel_instance = None;
    let mut release_root = None;
    let mut metrics_dir = None;
    let mut wrkq_endpoint = None;
    let mut it = rest.iter();
    while let Some(flag) = it.next() {
        #[cfg(windows)]
        if flag == "--stop-on-stdin-eof" && !stop_on_stdin_eof {
            stop_on_stdin_eof = true;
            continue;
        }
        if flag == "--wrkq-endpoint" {
            let endpoint = it
                .next()
                .and_then(|value| reqwest::Url::parse(value).ok())
                .filter(|url| matches!(url.scheme(), "http" | "https") && url.host().is_some())
                .unwrap_or_else(|| refuse_usage(args));
            wrkq_endpoint = Some(endpoint);
            continue;
        }
        if flag == "--kernel-instance" {
            let Some(value) = it.next() else {
                refuse_usage(args)
            };
            // Use cardo's instance validation, keeping it off the aspc path.
            if cardo_app::parts::Args::parse(&["--instance".into(), value.clone()]).is_err() {
                refuse_usage(args);
            }
            kernel_instance = Some(value.clone());
            continue;
        }
        let value = it.next().map(PathBuf::from);
        let slot = match flag.as_str() {
            "--socket" => &mut socket,
            "--upstream" => &mut upstream,
            "--log" => &mut log,
            "--kernel-socket" => &mut kernel_socket,
            "--kernel-root" => &mut kernel_root,
            "--release-root" => &mut release_root,
            "--metrics-dir" => &mut metrics_dir,
            _ => refuse_usage(args),
        };
        match value {
            Some(v) if v.is_absolute() => *slot = Some(v),
            _ => refuse_usage(args),
        }
    }
    let socket: PathBuf = socket.unwrap_or_else(|| refuse_usage(args));
    let dir = socket.parent().map(Path::to_path_buf).unwrap_or_default();
    Options {
        #[cfg(windows)]
        stop_on_stdin_eof,
        upstream,
        kernel_socket: kernel_socket.unwrap_or_else(|| dir.join("raspd-kernel.sock")),
        kernel_root,
        kernel_instance,
        socket,
        log,
        release_root,
        metrics_dir,
        wrkq_endpoint: wrkq_endpoint
            .or_else(|| authority::DEFAULT_ENDPOINT.parse().ok())
            .unwrap_or_else(|| refuse_usage(args)),
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--help" | "-h") => {
            #[cfg(unix)]
            println!("{USAGE}");
            #[cfg(windows)]
            println!("{USAGE} [--stop-on-stdin-eof]");
            return;
        }
        Some("--version") => {
            println!(
                "raspd {} ({})",
                env!("CARGO_PKG_VERSION"),
                native::RASPD_SOURCE_COMMIT
            );
            return;
        }
        _ => {}
    }
    let options = parse(&args);
    let log = match Log::open(options.log.clone()) {
        Ok(log) => log,
        Err(error) => {
            eprintln!(
                "{}",
                logs::line(
                    "error",
                    "raspd",
                    "raspd.fatal",
                    vec![("error".into(), J::str(format!("spawn log thread: {error}")))]
                )
            );
            std::process::exit(1);
        }
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            log.lifecycle(
                "error",
                "raspd.fatal",
                vec![("error".into(), J::str(format!("tokio runtime: {error}")))],
            );
            log.flush();
            std::process::exit(1);
        }
    };
    let code = runtime.block_on(async {
        match serve(options, log.clone()).await {
            Ok(()) => 0,
            Err(error) => {
                log.lifecycle(
                    "error",
                    "raspd.fatal",
                    vec![("error".into(), J::Str(error))],
                );
                1
            }
        }
    });
    log.flush();
    std::process::exit(code);
}

async fn serve(options: Options, log: Log) -> Result<(), String> {
    let release_root = release::locate(options.release_root.as_deref())?;
    let release = release::read(&release_root)?;
    let warn_log = log.clone();
    let metrics = metrics::Metrics::new(
        "raspd",
        &format!("raspd/{}", release.release_id),
        options
            .metrics_dir
            .clone()
            .unwrap_or_else(|| metrics::resolve_dir(release::var_root(&release.root).as_deref())),
        Arc::new(move |event: &str, data| warn_log.event("warn", "metrics", event, data)),
    )
    .map_err(|e| format!("spawn metrics thread: {e}"))?;
    let upstream_display = options
        .upstream
        .as_ref()
        .map(|u| u.display().to_string())
        .unwrap_or_default();
    let upstream_json = || match &options.upstream {
        Some(u) => J::str(u.display().to_string()),
        None => J::Null,
    };
    let observations = Arc::new(Observations::new(ServiceInfo {
        role: if options.upstream.is_some() {
            "front"
        } else {
            "sole"
        }
        .into(),
        release_id: release.release_id.clone(),
        source_commit: release.source_commit.clone(),
        built_at: release.built_at.clone(),
        raspd_source_commit: native::RASPD_SOURCE_COMMIT.into(),
        socket: options.socket.display().to_string(),
        upstream_socket: upstream_display.clone(),
        pid: std::process::id(),
        started_at: now_iso(),
    }));

    #[cfg(windows)]
    server::reclaim_stale_socket(&options.socket).await?;
    #[cfg(unix)]
    server::reclaim_stale_socket(&options.socket)?;
    let listener = crate::socket::LocalListener::bind(&options.socket)
        .map_err(|e| format!("bind {}: {e}", options.socket.display()))?;
    #[cfg(unix)]
    let bound_inode = std::fs::metadata(&options.socket)
        .map(|m| std::os::unix::fs::MetadataExt::ino(&m))
        .ok();
    log.event(
        "info",
        "rpc",
        "rpc.listen",
        vec![
            ("listener".into(), J::str("raspd")),
            (
                "address".into(),
                J::str(options.socket.display().to_string()),
            ),
            ("upstream".into(), upstream_json()),
        ],
    );

    #[cfg(unix)]
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    let mut int = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())
        .map_err(|e| e.to_string())?;

    let authority = Arc::new(authority::Authority::new(
        release.clone(),
        options.wrkq_endpoint,
        log.clone(),
    )?);
    let kernel_authority = authority.clone();
    let kernel_log = log.clone();

    // If the mount cannot start, the aspc listener still serves.
    // The parts install no signal handlers. All blocking kernel work lives
    // outside tokio's async workers; this runtime owns both retire paths.
    let kernel_observations = observations.clone();
    let kernel_args = cardo_app::parts::Args {
        socket: Some(options.kernel_socket.clone()),
        root: Some(options.kernel_root.unwrap_or_else(kernel::default_root)),
        instance: options.kernel_instance.clone(),
        ..Default::default()
    };
    let kernel = match tokio::task::spawn_blocking(move || {
        kernel::start(
            kernel_observations,
            kernel_args,
            RETIRE_LIMIT,
            kernel_authority,
            kernel_log,
        )
    })
    .await
    .unwrap_or_else(|e| Err(format!("kernel startup task: {e}")))
    {
        Ok(kernel) => Some(kernel),
        Err(error) => {
            log.lifecycle(
                "error",
                "raspd.kernel_failed",
                vec![
                    (
                        "socket".into(),
                        J::str(options.kernel_socket.display().to_string()),
                    ),
                    ("error".into(), J::Str(error)),
                ],
            );
            None
        }
    };

    let shared = server::Shared::new(
        release.clone(),
        options.upstream.clone(),
        log.clone(),
        Some(metrics.clone()),
        observations,
        authority,
    );
    let stop = Arc::new(Notify::new());
    let accept = tokio::spawn(server::serve(shared.clone(), listener, stop.clone()));
    // The ready line (cardo embedding guide §3): accepting on both sockets.
    // One L2 line on stdout, which launchd sends to raspd.err.log.
    println!(
        "{}",
        logs::line(
            "info",
            "raspd",
            "raspd.ready",
            vec![
                ("status".into(), J::str("serving")),
                (
                    "socket".into(),
                    J::str(options.socket.display().to_string())
                ),
                (
                    "kernelSocket".into(),
                    J::str(options.kernel_socket.display().to_string())
                ),
                ("pid".into(), J::Num(std::process::id() as f64)),
            ],
        )
    );
    log.lifecycle(
        "info",
        "raspd.serving",
        vec![
            ("release".into(), J::str(&release.release_id)),
            ("sourceCommit".into(), J::str(&release.source_commit)),
            (
                "raspdSourceCommit".into(),
                J::str(native::RASPD_SOURCE_COMMIT),
            ),
            (
                "socket".into(),
                J::str(options.socket.display().to_string()),
            ),
            ("upstream".into(), upstream_json()),
            (
                "kernelSocket".into(),
                J::str(options.kernel_socket.display().to_string()),
            ),
            (
                "metricsDir".into(),
                J::str(metrics.dir().display().to_string()),
            ),
            ("pid".into(), J::Num(std::process::id() as f64)),
        ],
    );

    #[cfg(unix)]
    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
    }

    #[cfg(windows)]
    if options.stop_on_stdin_eof {
        // A blocking stdin read must not keep the Tokio pool alive on Ctrl-C.
        let (tx, rx) = tokio::sync::oneshot::channel();
        std::thread::Builder::new()
            .name("keeper-stdin".into())
            .spawn(move || {
                let result = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
                let _ = tx.send(result);
            })
            .map_err(|e| e.to_string())?;
        tokio::select! {
            signal=tokio::signal::ctrl_c()=>signal.map_err(|e|e.to_string())?,
            result=rx=>{
                result.map_err(|e|e.to_string())?.map_err(|e|e.to_string())?;
            }
        }
    } else {
        tokio::signal::ctrl_c().await.map_err(|e| e.to_string())?;
    }
    // Retire like Bun: stop admitting, remove our socket node (only if it is
    // still ours), let in-flight requests finish, then exit.
    log.event(
        "info",
        "raspd",
        "retire.begin",
        vec![("outstanding".into(), J::Num(shared.outstanding() as f64))],
    );
    stop.notify_waiters();
    let _ = accept.await;
    #[cfg(unix)]
    let still_ours = std::fs::metadata(&options.socket)
        .map(|m| Some(std::os::unix::fs::MetadataExt::ino(&m)) == bound_inode)
        .unwrap_or(false);
    #[cfg(unix)]
    if still_ours {
        let _ = std::fs::remove_file(&options.socket);
    }
    #[cfg(windows)]
    let _ = server::reclaim_stale_socket(&options.socket).await;
    let kernel_retire =
        tokio::task::spawn_blocking(move || kernel.map(kernel::Kernel::stop_and_join).transpose());
    shared.retire(RETIRE_LIMIT).await;
    if let Err(error) = kernel_retire.await.map_err(|e| e.to_string())? {
        log.lifecycle(
            "error",
            "raspd.kernel_teardown_failed",
            vec![("error".into(), J::Str(error))],
        );
    }
    metrics.drain(true);
    log.event("info", "raspd", "retire.drained", vec![]);
    log.lifecycle(
        "info",
        "raspd.exit",
        vec![("release".into(), J::str(&release.release_id))],
    );
    Ok(())
}
