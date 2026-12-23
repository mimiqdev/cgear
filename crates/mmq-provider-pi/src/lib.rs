//! Pi provider adapter ported from T3 Code's `packages/provider-pi`.

pub mod adapter;
pub mod mcp_extension;
pub mod models;
pub mod rpc;
pub mod status;

pub use adapter::{PiAdapterConfig, PiProviderAdapter};
pub use mcp_extension::{
    MMQ_DEVELOPER_INSTRUCTIONS_ENV, MMQ_EXTRA_MCP_SERVERS_ENV, MMQ_MCP_BEARER_TOKEN_ENV,
    MMQ_MCP_URL_ENV, MMQ_PI_EXTENSION_PATH_ENV, MMQ_RUNTIME_MODE_ENV, PI_FILE_CHANGE_TOOLS,
    PI_MMQ_MCP_EXTENSION_FILENAME, PI_MMQ_MCP_EXTENSION_SOURCE, PiLaunchSpec, PiMcpConfig,
    build_pi_rpc_launch, default_extension_cache_dir, extra_http_mcp_servers_json,
    materialize_mcp_extension, runtime_mode_env_value,
};
pub use models::{
    PI_INHERIT_MODEL_SLUG, PI_THINKING_LEVELS, PiModelRef, PiReportedModel, build_catalog,
    clamp_thinking_level, find_reported_pi_model, is_pi_thinking_level, parse_available_models,
    pi_capabilities, resolve_pi_model_slug, supported_thinking_levels, to_provider_model_info,
};
pub use rpc::{
    DEFAULT_REQUEST_TIMEOUT, DroppedPiRecord, FramedBatch, JsonlFramer, MAX_PI_RECORD_BYTES,
    PiRpcConnection, PiRpcError, PiRpcSpawnOptions,
};
pub use status::{
    DEFAULT_VERSION_PROBE_TIMEOUT, parse_version_output, probe_status, probe_status_with_timeout,
};
