mod broker;
mod claude;
mod claude_host;
mod claude_tmux;
mod codex;
mod display_command;
mod events;
mod invocation;
mod presentation;
mod unix;

use std::io;

use harness_broker_experimental::protocol;
use serde_json::json;

use broker::serve;
use unix::stdout_frame;

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args == ["--release-info"] {
        return stdout_frame(
            protocol::release_info()?
                .ok_or_else(|| io::Error::other("No embedded release identity"))?,
        );
    }
    if args == ["drivers", "--json"] {
        let hello = protocol::hello(
            &json!({"clientInfo":{"name":"inventory"},"protocolVersions":[protocol::PROTOCOL]}),
            true,
        )
        .map_err(|error| io::Error::other(error.message))?;
        return stdout_frame(hello["drivers"].clone());
    }
    match args.as_slice() {
        [run, transport, stdio]
            if run == "run" && transport == "--transport" && stdio == "stdio" =>
        {
            serve(None).await
        }
        [run, transport, unix, flags @ ..]
            if run == "run" && transport == "--transport" && unix == "unix" =>
        {
            let options = unix::Options::parse(flags)?;
            tokio::task::LocalSet::new()
                .run_until(serve(Some(options)))
                .await
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Usage: harness-broker-experimental run --transport stdio|unix",
        )),
    }
}
