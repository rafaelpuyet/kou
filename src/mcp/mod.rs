//! MCP layer: server configuration, local access rules, manifest editing, JSON-RPC client over
//! a pluggable transport, stdio transport, server manager and registry tool adapters.
pub mod access;
pub mod client;
pub mod config;
pub mod http;
pub mod manager;
pub mod manifest;
pub mod manifest_validation;
pub mod tools;
pub mod transport;

pub use access::{McpAccessData, McpAccessLookup, McpToolRule, policy_access, read_mcp_access};
pub use client::{McpClient, McpError, McpToolInfo};
pub use config::{
    McpServerConfig, McpTransport, manifest_path, mcp_file_configs, mcp_server_configs,
    mcp_source_configs, merge_mcp_configs,
};
pub use http::HttpTransport;
pub use manager::{McpInventoryItem, McpManager, McpToolDescriptor, TransportFactory};
pub use manifest::{
    McpAccessView, McpServerSource, McpServerView, list_mcp_servers, mark_mcp_reload,
    remove_mcp_server, set_mcp_server_access, upsert_mcp_server,
};
pub use manifest_validation::{McpManifestError, parse_mcp_name};
pub use tools::{McpDispatchTool, McpTool, register_mcp_tools, tool_result_text};
pub use transport::{StdioTransport, Transport};
