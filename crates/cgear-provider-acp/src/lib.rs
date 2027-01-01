//! Generic ACP v1 (+ optional `_meta.lody` v1 extension) provider adapter for c-gear.

pub mod adapter;
mod attachments;
pub mod capabilities;
mod event_pump;
mod handshake;
pub mod protocol;
pub mod rpc;
mod session_state;

pub use adapter::{AcpAdapterConfig, AcpProviderAdapter, probe_status_with_timeout};
pub use capabilities::{
    LodyCapabilities, LodySteeringCapability, LodySteeringTransport,
    acp_capabilities_from_initialize, base_acp_capabilities, parse_lody_capabilities,
};
pub use protocol::{
    ACP_DEFAULT_MODEL, PermissionDisposition, default_model_catalog, extract_compaction_reason,
    extract_model_catalog, extract_origin_project_path, parse_available_modes,
    parse_lody_activity_update, parse_lody_rate_limits_update, parse_lody_subagent_event,
    parse_lody_usage_update, parse_usage, permission_disposition,
    permission_response_for_decision,
};
pub use rpc::{
    AcpIncomingEvent, AcpRpcConnection, AcpRpcError, AcpRpcSpawnOptions, DEFAULT_REQUEST_TIMEOUT,
    DroppedAcpRecord, FramedBatch, JsonlFramer, MAX_ACP_RECORD_BYTES,
};
