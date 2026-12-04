//! Claude actuates input in an HRC-owned pane. HRC owns pane lifetime and attach.
use std::{
    fs, io,
    os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt},
    path::Path,
    sync::LazyLock,
    time::Duration,
};

use regex::Regex;
use serde_json::Value;
use tokio::{
    process::Command,
    time::{Instant, sleep, timeout},
};

use crate::{claude_host::Delivery, presentation::tmux_target};

const IO_LIMIT: Duration = Duration::from_secs(2);
const CONFIRM_LIMIT: Duration = Duration::from_millis(1500);
const CONFIRM_POLL: Duration = Duration::from_millis(150);
const LAUNCH_ATTEMPTS: usize = 5;
static SGR: LazyLock<Result<Regex, regex::Error>> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9;:]*m"));

pub struct Pane {
    lease: Value,
    socket_identity: (u64, u64),
}

impl Pane {
    pub async fn open(lease: &Value) -> io::Result<Self> {
        let socket = leased_socket(lease)?;
        let pane = Self {
            lease: lease.clone(),
            socket_identity: socket_identity(socket)?,
        };
        pane.target().await?;
        Ok(pane)
    }

    async fn target(&self) -> io::Result<(&str, &str)> {
        let socket = leased_socket(&self.lease)?;
        if socket_identity(socket)? != self.socket_identity {
            return Err(io::Error::other("HRC tmux lease socket was replaced"));
        }
        timeout(IO_LIMIT, tmux_target(&self.lease)).await?
    }

    async fn launch_capture(&self) -> io::Result<String> {
        let (socket, pane) = self.target().await?;
        tmux(socket, &["capture-pane", "-p", "-t", pane, "-S", "-200"]).await
    }

    async fn launch_observed(&self, predicate: impl Fn(&str) -> bool) -> io::Result<bool> {
        let deadline = Instant::now() + CONFIRM_LIMIT;
        loop {
            if predicate(&compact(&self.launch_capture().await?)) {
                return Ok(true);
            }
            if Instant::now() >= deadline {
                return Ok(false);
            }
            sleep(CONFIRM_POLL).await;
        }
    }

    pub async fn launch(&self, root: &Path, command: &str) -> io::Result<()> {
        let tail: String = command
            .chars()
            .rev()
            .take(60)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .filter(|ch| !ch.is_whitespace())
            .collect();
        for attempt in 0..LAUNCH_ATTEMPTS {
            if attempt > 0 {
                // Discard the shell's partial line before trying the launch paste again.
                self.interrupt().await?;
            }
            self.paste(root, command).await?;
            if !self
                .launch_observed(|screen| screen.contains(&tail))
                .await?
            {
                continue;
            }
            for _ in 0..LAUNCH_ATTEMPTS {
                self.key("Enter").await?;
                if self
                    .launch_observed(|screen| !screen.ends_with(&tail))
                    .await?
                {
                    return Ok(());
                }
            }
            return Err(io::Error::other(
                "tmux did not submit the Claude launch command",
            ));
        }
        Err(io::Error::other(
            "tmux did not render the Claude launch command",
        ))
    }

    async fn key(&self, key: &str) -> io::Result<()> {
        let (socket, pane) = self.target().await?;
        tmux(socket, &["send-keys", "-t", pane, key]).await?;
        Ok(())
    }

    pub async fn interrupt(&self) -> io::Result<()> {
        self.key("C-c").await
    }

    async fn paste(&self, root: &Path, text: &str) -> io::Result<()> {
        use io::Write;

        let buffer = format!("hb-{}", uuid::Uuid::new_v4().simple());
        let file = root.join(&buffer);
        let result = async {
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&file)?
                .write_all(text.as_bytes())?;
            let (socket, pane) = self.target().await?;
            // Prompt text stays off argv, and tmux brackets the paste even when
            // the PTY hands large or multiline input to Claude in several reads.
            let result = tmux(
                socket,
                &[
                    "load-buffer",
                    "-b",
                    &buffer,
                    &file.to_string_lossy(),
                    ";",
                    "paste-buffer",
                    "-d",
                    "-p",
                    "-b",
                    &buffer,
                    "-t",
                    pane,
                ],
            )
            .await;
            if result.is_err()
                && let Ok((socket, _)) = self.target().await
            {
                let _ = tmux(socket, &["delete-buffer", "-b", &buffer]).await;
            }
            result.map(|_| ())
        }
        .await;
        let _ = fs::remove_file(file);
        result
    }

    async fn empty_input(&self) -> io::Result<bool> {
        let (socket, pane) = self.target().await?;
        let position = tmux(
            socket,
            &[
                "display-message",
                "-p",
                "-t",
                pane,
                "#{cursor_x}:#{cursor_y}:#{pane_dead}",
            ],
        )
        .await?;
        let fields: Vec<_> = position.trim().split(':').collect();
        let ["2", row, "0"] = fields.as_slice() else {
            return Ok(false);
        };
        if row.parse::<u32>().is_err() {
            return Ok(false);
        }
        let styled = tmux(
            socket,
            &["capture-pane", "-p", "-e", "-t", pane, "-S", row, "-E", row],
        )
        .await?;
        let sgr = SGR.as_ref().map_err(io::Error::other)?;
        let plain = sgr.replace_all(&styled, "");
        let plain = plain.trim_start();
        let empty = plain
            .strip_prefix('❯')
            .is_some_and(|tail| tail.trim().is_empty());
        // A dim placeholder or queued-message hint is not editable input.
        Ok(empty
            || styled
                .split_once('❯')
                .is_some_and(|(_, tail)| tail.contains("\x1b[2m")))
    }

    pub async fn deliver(&self, root: &Path, text: &str, steer: bool) -> Delivery {
        if !self.empty_input().await.unwrap_or(false)
            || (steer && !self.empty_input().await.unwrap_or(false))
        {
            return Delivery::Held;
        }
        match self.submit(root, text, steer).await {
            Ok(()) => Delivery::Written,
            // Only the guard can hold a delivery. After paste begins, native
            // evidence must resolve it, even if the pane looks unchanged.
            Err(error) => Delivery::Uncertain(error),
        }
    }

    async fn submit(&self, root: &Path, text: &str, steer: bool) -> io::Result<()> {
        self.paste(root, text).await?;
        if !steer {
            sleep(Duration::from_secs(1)).await;
        }
        self.key("Enter").await?;
        if steer {
            let deadline = Instant::now() + CONFIRM_LIMIT;
            while !self.empty_input().await? {
                if Instant::now() >= deadline {
                    return Err(io::Error::other(
                        "Claude input did not clear after tmux steer",
                    ));
                }
                sleep(CONFIRM_POLL).await;
            }
        }
        Ok(())
    }
}

fn leased_socket(lease: &Value) -> io::Result<&str> {
    lease["socketPath"]
        .as_str()
        .ok_or_else(|| io::Error::other("Missing leased tmux socket"))
}

fn socket_identity(socket: &str) -> io::Result<(u64, u64)> {
    let metadata = fs::symlink_metadata(socket)?;
    if !metadata.file_type().is_socket() {
        return Err(io::Error::other("HRC tmux lease requires a Unix socket"));
    }
    Ok((metadata.dev(), metadata.ino()))
}

fn compact(text: &str) -> String {
    text.chars().filter(|ch| !ch.is_whitespace()).collect()
}

async fn tmux(socket: &str, args: &[&str]) -> io::Result<String> {
    let output = timeout(
        IO_LIMIT,
        Command::new("tmux")
            .kill_on_drop(true)
            .args(["-S", socket])
            .args(args)
            .output(),
    )
    .await??;
    if !output.status.success() {
        return Err(io::Error::other(format!(
            "tmux: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    String::from_utf8(output.stdout).map_err(io::Error::other)
}
