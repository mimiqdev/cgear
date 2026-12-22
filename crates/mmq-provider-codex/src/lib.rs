//! Codex `app-server` provider adapter for mmq-studio.

pub mod adapter;
pub mod models;
pub mod rpc;
pub mod status;

pub use adapter::{CodexAdapterConfig, CodexProviderAdapter};
pub use models::{
    CODEX_DEFAULT_MODEL, build_catalog, codex_capabilities, default_model_entry,
    parse_model_list_response,
};
pub use rpc::{
    CODEX_CLIENT_NAME, CODEX_CLIENT_VERSION, CodexRpcConnection, CodexRpcError, CodexRpcIncoming,
    CodexRpcSpawnOptions, DEFAULT_INITIALIZE_TIMEOUT, DEFAULT_REQUEST_TIMEOUT, JsonlFramer,
    MAX_CODEX_RECORD_BYTES, MMQ_MCP_BEARER_TOKEN_ENV, MMQ_MCP_URL_ENV, build_extra_mcp_config_args,
    build_initialize_params, build_mcp_config_args,
};
pub use status::{
    DEFAULT_VERSION_PROBE_TIMEOUT, parse_version_output, probe_status, probe_status_with_timeout,
};
