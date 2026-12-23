//! Codex `app-server` provider adapter for c-gear.

pub mod adapter;
pub mod elicitation;
pub mod models;
pub mod revert;
pub mod rpc;
pub mod status;

pub use adapter::{CodexAdapterConfig, CodexProviderAdapter};
pub use elicitation::{
    McpApprovalOption, McpElicitationDescription, McpElicitationRejection, PendingMcpElicitation,
    PreparedMcpElicitation, describe_mcp_elicitation, mcp_elicitation_offers_session_approval,
    persistable_codex_mcp_tool, prepare_mcp_elicitation, to_mcp_elicitation_response,
};
pub use models::{
    CODEX_DEFAULT_MODEL, build_catalog, codex_capabilities, default_model_entry,
    parse_model_list_response,
};
pub use revert::{
    CodexKnownTurn, CodexKnownTurnStatus, CodexRevertError, CodexRevertResult,
    CodexRevertStrategy, CodexRollbackPlan, CodexRollbackTarget, CodexRollbackThreadInput,
    CodexRollbackThreadOutput, CodexThreadHistoryMetadata, CodexThreadHistoryMode,
    MissingKnownTurnsPolicy, read_thread_history_metadata, resolve_codex_rollback_plan,
    revert_codex_thread, revert_codex_thread_after_turn, revert_codex_thread_from_known_turns,
};
pub use rpc::{
    CODEX_CLIENT_NAME, CODEX_CLIENT_VERSION, CodexRpcConnection, CodexRpcError, CodexRpcIncoming,
    CodexRpcSpawnOptions, DEFAULT_INITIALIZE_TIMEOUT, DEFAULT_REQUEST_TIMEOUT, JsonlFramer,
    MAX_CODEX_RECORD_BYTES, CGEAR_MCP_BEARER_TOKEN_ENV, CGEAR_MCP_URL_ENV, build_extra_mcp_config_args,
    build_initialize_params, build_mcp_config_args,
};
pub use status::{
    DEFAULT_VERSION_PROBE_TIMEOUT, parse_version_output, probe_status, probe_status_with_timeout,
};
