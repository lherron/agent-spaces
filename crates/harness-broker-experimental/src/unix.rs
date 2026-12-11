//! Controller sessions are replaceable. The listener, invocation and journal
//! belong to the worker process and survive a controller going away.
use std::{
    cell::RefCell,
    collections::HashMap,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::PathBuf,
    rc::Rc,
};

use chrono::Utc;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::mpsc,
};

use crate::protocol;

pub type Client = u64;
pub const STDIO: Client = 0;

pub(super) enum ClientInput {
    Line(Client, String),
    Closed(Client),
}

#[derive(Clone, Default)]
pub struct Output(Rc<RefCell<Connections>>);

#[derive(Default)]
struct Connections {
    writers: HashMap<Client, mpsc::Sender<Value>>,
    controller: Option<Client>,
    observers: HashMap<Client, Option<u64>>,
}

impl Output {
    pub fn send(&self, client: Client, frame: Value) -> io::Result<()> {
        if client == STDIO {
            return stdout_frame(frame);
        }
        let mut connections = self.0.borrow_mut();
        if connections
            .writers
            .get(&client)
            .is_some_and(|writer| writer.try_send(frame).is_err())
        {
            // A dead or stalled controller must never block native ingestion.
            // Its next connection recovers the committed frames from replay.
            connections.writers.remove(&client);
        }
        Ok(())
    }

    pub fn event(&self, params: Value) -> io::Result<()> {
        let target = self.0.borrow().controller;
        if let Some(target) = target {
            self.send(
                target,
                json!({"jsonrpc":"2.0","method":"invocation.event","params":params}),
            )?;
        }
        let seq = params["seq"].as_u64().unwrap_or(0);
        let subscribers: Vec<_> = self
            .0
            .borrow()
            .observers
            .iter()
            .filter_map(|(&client, &cursor)| cursor.filter(|cursor| seq > *cursor).map(|_| client))
            .collect();
        if !subscribers.is_empty() {
            let mut event = params;
            if event["type"] == "turn.completed"
                && event["payload"].get("result").is_none()
                && let Some(value) = event["payload"].get("finalOutput").cloned()
            {
                event["payload"]["result"] = value;
            }
            for client in subscribers {
                self.send(
                    client,
                    json!({"jsonrpc":"2.0","method":"invocation.event","params":event}),
                )?;
                self.subscribe(client, seq);
            }
        }
        Ok(())
    }

    pub fn is_observer(&self, client: Client) -> bool {
        self.0.borrow().observers.contains_key(&client)
    }

    pub fn subscribe(&self, client: Client, seq: u64) {
        if let Some(cursor) = self.0.borrow_mut().observers.get_mut(&client) {
            *cursor = Some(seq);
        }
    }

    pub fn reply(
        &self,
        client: Client,
        id: Value,
        result: crate::protocol::Result<Value>,
    ) -> io::Result<()> {
        self.send(client, reply_frame(id, result))
    }

    pub fn controller(&self) -> Option<Client> {
        self.0.borrow().controller
    }

    pub fn attach(&self, client: Client) -> io::Result<()> {
        let previous = self.0.borrow_mut().controller.replace(client);
        if let Some(previous) = previous.filter(|previous| *previous != client) {
            self.send(
                previous,
                json!({"jsonrpc":"2.0","method":"control.fenced",
                "params":{"code":-32015,"message":"Controller fenced by a newer attach"}}),
            )?;
            self.0.borrow_mut().writers.remove(&previous);
        }
        Ok(())
    }

    pub fn disconnect(&self, client: Client) {
        let mut connections = self.0.borrow_mut();
        connections.writers.remove(&client);
        connections.observers.remove(&client);
        if connections.controller == Some(client) {
            connections.controller = None;
        }
    }
}

pub struct Options {
    socket: PathBuf,
    pub observer: Option<PathBuf>,
    ledger: PathBuf,
    pub runtime: String,
    pub host_session: String,
    pub generation: u64,
    token_digest: [u8; 32],
}

impl Options {
    pub fn parse(args: &[String]) -> io::Result<Self> {
        let invalid = || {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "Expected Unix socket, event ledger, runtime identity and attach token file",
            )
        };
        let mut flags = HashMap::new();
        for pair in args.chunks(2) {
            if pair.len() != 2 || flags.insert(pair[0].as_str(), pair[1].as_str()).is_some() {
                return Err(invalid());
            }
        }
        let mut take = |key| {
            flags
                .remove(key)
                .filter(|value| !value.is_empty())
                .ok_or_else(invalid)
        };
        let socket = PathBuf::from(take("--socket")?);
        let ledger = PathBuf::from(take("--event-ledger")?);
        let runtime = take("--runtime-id")?.to_owned();
        let host_session = take("--host-session-id")?.to_owned();
        let generation = take("--generation")?.parse().map_err(|_| invalid())?;
        let token_file = PathBuf::from(take("--attach-token-file")?);
        let observer = flags
            .remove("--experimental-observer-socket")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HARNESS_BROKER_OBSERVER_SOCKET").map(PathBuf::from));
        let mode = flags
            .remove("--experimental-observer-mode")
            .map(str::to_owned)
            .or_else(|| std::env::var("HARNESS_BROKER_OBSERVER_MODE").ok());
        if observer
            .as_ref()
            .is_some_and(|path| !path.is_absolute() || path == &socket)
            || mode.as_deref().is_some_and(|mode| mode != "observe")
            || !flags.is_empty()
            || !socket.is_absolute()
            || !ledger.is_absolute()
            || !token_file.is_absolute()
        {
            return Err(invalid());
        }
        let token = fs::read(token_file)?;
        if token.is_empty() {
            return Err(invalid());
        }
        Ok(Self {
            socket,
            observer,
            ledger,
            runtime,
            host_session,
            generation,
            token_digest: Sha256::digest(token).into(),
        })
    }

    pub fn matches(&self, params: &Value) -> bool {
        let Some(token) = params["attachToken"].as_str() else {
            return false;
        };
        let digest = Sha256::digest(token.as_bytes());
        let difference = digest
            .iter()
            .zip(self.token_digest)
            .fold(0u8, |diff, (a, b)| diff | (a ^ b));
        difference == 0
            && params["runtimeId"] == self.runtime
            && params["hostSessionId"] == self.host_session
            && params["generation"] == self.generation
    }

    pub fn open_ledger(&self, invocation_id: &str) -> io::Result<Ledger> {
        Ledger::create(self.ledger.clone(), invocation_id)
    }

    pub fn bind(&self) -> io::Result<(UnixListener, SocketLease)> {
        // HRC gives each lease a fresh directory. Refuse any existing entry
        // so a worker can never take over another worker's socket or history.
        bind(&self.socket)
    }
}

pub fn bind(path: &std::path::Path) -> io::Result<(UnixListener, SocketLease)> {
    let listener = UnixListener::bind(path)?;
    let inode = fs::symlink_metadata(path)?.ino();
    let lease = SocketLease {
        path: path.into(),
        inode,
    };
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    Ok((listener, lease))
}

pub struct SocketLease {
    path: PathBuf,
    inode: u64,
}

impl Drop for SocketLease {
    fn drop(&mut self) {
        if fs::symlink_metadata(&self.path).is_ok_and(|metadata| metadata.ino() == self.inode) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub async fn accept(
    listener: UnixListener,
    output: Output,
    input: mpsc::Sender<ClientInput>,
    observer: bool,
) -> io::Result<()> {
    let mut next_client = if observer { 1 << 63 } else { 1 };
    loop {
        let (stream, _) = listener.accept().await?;
        let client = next_client;
        next_client += 1;
        let (tx, rx) = mpsc::channel(1024);
        {
            let mut connections = output.0.borrow_mut();
            connections.writers.insert(client, tx);
            if observer {
                connections.observers.insert(client, None);
            }
        }
        tokio::task::spawn_local(connection(stream, client, rx, input.clone()));
    }
}

async fn connection(
    stream: UnixStream,
    client: Client,
    mut output: mpsc::Receiver<Value>,
    input: mpsc::Sender<ClientInput>,
) {
    let (read, mut write) = stream.into_split();
    let mut lines = BufReader::new(read).lines();
    let read = async {
        while let Ok(Some(line)) = lines.next_line().await {
            if input.send(ClientInput::Line(client, line)).await.is_err() {
                break;
            }
        }
    };
    let write = async {
        while let Some(frame) = output.recv().await {
            let mut line = serde_json::to_vec(&frame)?;
            line.push(b'\n');
            write.write_all(&line).await?;
        }
        Ok::<(), io::Error>(())
    };
    tokio::select! {
        _ = read => {},
        _ = write => {},
    }
    let _ = input.send(ClientInput::Closed(client)).await;
}

pub struct Ledger {
    file: File,
    directory: PathBuf,
    index: Connection,
    invocation_id: String,
    pub events: Vec<Value>,
    acked: u64,
}

impl Ledger {
    fn create(path: PathBuf, invocation_id: &str) -> io::Result<Self> {
        let directory = path
            .parent()
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Event ledger path has no parent",
                )
            })?
            .to_path_buf();
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        file.sync_all()?;

        let index_path = directory.join("ledger-index.db");
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&index_path)?;
        let mut index = Connection::open(&index_path).map_err(io::Error::other)?;
        index
            .execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;")
            .map_err(io::Error::other)?;
        let transaction = index.transaction().map_err(io::Error::other)?;
        transaction
            .execute_batch(
                "CREATE TABLE consumer_state (
                    invocation_id       TEXT PRIMARY KEY,
                    acked_through_seq   INTEGER NOT NULL,
                    retention_floor_seq INTEGER NOT NULL,
                    updated_at          TEXT NOT NULL
                ) STRICT",
            )
            .map_err(io::Error::other)?;
        // This worker retains the full committed prefix for its entire lease.
        transaction
            .execute(
                "INSERT INTO consumer_state VALUES (?1, 0, 0, ?2)",
                params![invocation_id, Utc::now().to_rfc3339()],
            )
            .map_err(io::Error::other)?;
        transaction.commit().map_err(io::Error::other)?;
        File::open(&directory)?.sync_all()?;
        Ok(Self {
            file,
            directory,
            index,
            invocation_id: invocation_id.to_owned(),
            events: Vec::new(),
            acked: 0,
        })
    }

    pub fn directory(&self) -> &std::path::Path {
        &self.directory
    }

    pub fn commit(&mut self, event: &Value) -> io::Result<()> {
        let mut line = serde_json::to_vec(event)?;
        line.push(b'\n');
        self.file.write_all(&line)?;
        self.file.sync_data()?;
        self.events.push(event.clone());
        Ok(())
    }

    pub fn ack(&mut self, through: u64) -> io::Result<()> {
        if through == self.acked {
            return Ok(());
        }
        let cursor = i64::try_from(through).map_err(io::Error::other)?;
        let updated = self
            .index
            .execute(
                "UPDATE consumer_state SET acked_through_seq = ?1, updated_at = ?2
                 WHERE invocation_id = ?3",
                params![cursor, Utc::now().to_rfc3339(), self.invocation_id],
            )
            .map_err(io::Error::other)?;
        if updated != 1 {
            return Err(io::Error::other("Missing invocation consumer state"));
        }
        self.acked = through;
        Ok(())
    }

    pub fn acked(&self) -> u64 {
        self.acked
    }
}

fn reply_frame(id: Value, result: protocol::Result<Value>) -> Value {
    match result {
        Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
        Err(error) => {
            let mut value = json!({"code": error.code, "message": error.message});
            if let Some(data) = error.data {
                value["data"] = data;
            }
            json!({"jsonrpc": "2.0", "id": id, "error": value})
        }
    }
}

pub(super) fn stdout_frame(frame: Value) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &frame)?;
    stdout.write_all(b"\n")?;
    stdout.flush()
}
