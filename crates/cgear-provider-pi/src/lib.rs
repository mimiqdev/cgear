//! Pi provider adapter ported from T3 Code's `packages/provider-pi`.

pub mod adapter;
pub mod binary;
mod isolated;
pub mod mcp_extension;
pub mod models;
pub mod rpc;
pub mod status;

pub use adapter::{PiAdapterConfig, PiProviderAdapter};
pub use binary::{
    MISE_WHICH_TIMEOUT, PiBinaryNotFound, PiBinarySource, ResolvedPiBinary, has_path_separator,
    known_mise_shim_candidates, resolve_pi_binary_async, resolve_pi_binary_from_path_and_shims,
};
pub use mcp_extension::{
    CGEAR_DEVELOPER_INSTRUCTIONS_ENV, CGEAR_EXTRA_MCP_SERVERS_ENV, CGEAR_MCP_BEARER_TOKEN_ENV,
    CGEAR_MCP_URL_ENV, CGEAR_PI_EXTENSION_PATH_ENV, CGEAR_RUNTIME_MODE_ENV, PI_FILE_CHANGE_TOOLS,
    PI_CGEAR_MCP_EXTENSION_FILENAME, PI_CGEAR_MCP_EXTENSION_SOURCE, PiLaunchSpec, PiMcpConfig,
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
