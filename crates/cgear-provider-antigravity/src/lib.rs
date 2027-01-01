//! Antigravity (`agy`) ACP provider adapter for c-gear.

pub mod adapter;
pub mod models;
pub mod spawn;
pub mod status;

pub use adapter::{AntigravityAdapterConfig, AntigravityProviderAdapter};
pub use cgear_acp_rpc::{
    AcpIncomingEvent, AcpRpcConnection, AcpRpcError, AcpRpcSpawnOptions, DEFAULT_REQUEST_TIMEOUT,
    DroppedAcpRecord, FramedBatch, JsonlFramer, MAX_ACP_RECORD_BYTES,
};
pub use models::{
    ANTIGRAVITY_DEFAULT_MODEL, CGEAR_MCP_BEARER_TOKEN_ENV, CGEAR_MCP_URL_ENV, PermissionDisposition,
    antigravity_capabilities, antigravity_capabilities_for_version,
    antigravity_capabilities_from_initialize,
    antigravity_permission_disposition, antigravity_permission_mode, antigravity_session_mode,
    default_model_catalog, extract_model_catalog, extract_user_input_question,
    is_antigravity_user_input_request, legacy_antigravity_family, parse_available_modes,
    permission_response_for_decision, user_input_response_for_answers,
};
pub use spawn::build_antigravity_acp_spawn_options;
pub use status::{
    DEFAULT_VERSION_PROBE_TIMEOUT, OPEN_MODEL_ACCESS_RELEASE, PROMPT_STEERING_RELEASE,
    antigravity_serves_t3_code, antigravity_steers_with_prompt, parse_antigravity_version,
    parse_version_output, probe_status, probe_status_with_timeout, probe_version,
    probe_version_with_timeout,
};
