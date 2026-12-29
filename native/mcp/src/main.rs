//! One stdio connection to one loopback instance. Discovery and execution both go
//! through the server so a permission change never leaves a privileged local copy.
use lionscope_core::client::Host;
use rmcp::{
    ErrorData, Peer, ServerHandler, ServiceExt,
    model::{
        CallToolRequestParams, CallToolResponse, ListToolsResult, PaginatedRequestParams,
        ServerCapabilities, ServerConfig,
    },
    service::{RequestContext, RoleClient, RoleServer},
    transport::{
        StreamableHttpClientTransport, async_rw::AsyncRwTransport, stdio,
        streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use std::{process::ExitCode, time::Duration};

const MAX_REPLY_BYTES: usize = 16 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 1024 * 1024;

struct Bridge {
    upstream: Peer<RoleClient>,
    info: ServerConfig,
}

impl ServerHandler for Bridge {
    fn get_info(&self) -> ServerConfig {
        self.info.clone()
    }

    async fn list_tools(
        &self,
        params: Option<PaginatedRequestParams>,
        _ctx: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, ErrorData> {
        self.upstream.list_tools(params).await.map_err(|_| {
            ErrorData::internal_error("Cannot list tools on the local Lionscope server.", None)
        })
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _ctx: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        // No retries, including after session expiry. Preserve structured results,
        // image content, annotations, and the server's tool-level errors.
        self.upstream.call_tool_once(request).await.map_err(|error|match error{
            rmcp::ServiceError::McpError(data)=>data,
            _=>ErrorData::internal_error("No confirmed result from Lionscope. Verify state before repeating the operation.",None),
        })
    }
}

fn config(host: Host) -> StreamableHttpClientTransportConfig {
    let mut config =
        StreamableHttpClientTransportConfig::with_uri(format!("{}/mcp", host.origin()));
    config.allow_stateless = true;
    config.reinit_on_expired_session = false;
    config.max_sse_event_size = MAX_REPLY_BYTES;
    config.max_json_response_size = MAX_REPLY_BYTES;
    config.max_concurrent_requests = 8;
    config
}

async fn run(host: Host) -> Result<(), &'static str> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(150))
        .build()
        .map_err(|_| "Cannot configure HTTP transport.")?;
    let transport = StreamableHttpClientTransport::with_client(client, config(host));
    let remote = tokio::time::timeout(Duration::from_secs(10), ().serve(transport))
        .await
        .map_err(|_| "Timed out connecting to Lionscope.")?
        .map_err(|_| "Start a compatible Lionscope server before connecting via stdio.")?;
    let upstream = remote.peer_info().ok_or("Missing server identification.")?;
    if upstream
        .server_info
        .as_ref()
        .is_none_or(|info| info.name != "lionscope")
        || upstream.capabilities.tools.is_none()
    {
        return Err("Expected a local Lionscope tool server.");
    }
    let mut info = ServerConfig::new(ServerCapabilities::builder().enable_tools().build());
    info.instructions = upstream.instructions.clone();
    let bridge = Bridge {
        upstream: remote.peer().clone(),
        info,
    };
    let (input, output) = stdio();
    let stdio = AsyncRwTransport::<RoleServer, _, _>::new(input, output)
        .with_max_line_length(MAX_LINE_BYTES);
    let server = bridge
        .serve(stdio)
        .await
        .map_err(|_| "Could not initialize MCP stdio.")?;
    let _ = server
        .waiting()
        .await
        .map_err(|_| "MCP stdio connection failed.")?;
    let _ = remote.cancel().await;
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ExitCode {
    if std::env::args_os().len() != 1 {
        eprintln!("Usage: LIONSCOPE_PORT=8701 lionscope-mcp");
        return ExitCode::FAILURE;
    }
    let Ok(host) = Host::from_env() else {
        eprintln!("Invalid LIONSCOPE_PORT.");
        return ExitCode::FAILURE;
    };
    match run(host).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message} (port {})", host.port());
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn loopback_only_with_response_bounds_and_no_session_replay() {
        let c = config(Host::new(18701).unwrap());
        assert_eq!(&*c.uri, "http://127.0.0.1:18701/mcp");
        assert!(!c.reinit_on_expired_session);
        assert_eq!(c.max_json_response_size, MAX_REPLY_BYTES);
        assert_eq!(c.max_sse_event_size, MAX_REPLY_BYTES);
    }
}
