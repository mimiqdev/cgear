//! Embedded `/mcp` HTTP JSON-RPC 2.0 server and per-run MCP credential registry.
//!
//! Each provider run receives a dedicated loopback bearer credential via the
//! `McpSessionFactory` hook in `cgear-core`. The Pi extension calls `/mcp` with
//! that credential to discover and invoke eager orchestration tools, search
//! deferred tools with `tool_search`, and run them with `tool_call`.

use std::collections::{BTreeMap, HashMap};
use std::net::SocketAddr;
use std::sync::Mutex;

use anyhow::{Context, Result};
use async_trait::async_trait;
use axum::http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use cgear_contracts::{
    Actor, ApprovalDecision, CommandId, CommandReceiptStatus, CreationSource,
    DelegatedAcceptanceState, DelegatedAcceptor, DelegatedTaskId,
    DelegatedTaskWorkState, InteractionMode, IsoDateTime, LinkOrigin, ModelSelection,
    OrchestrationCommand, ProjectId, ProviderInstanceId, ProviderOptionSelection,
    ProviderOptionValue, RemoteDelegationRecord, RequestId, RunId, RunStatus, RuntimeMode,
    RuntimeRequest, ScheduledTaskRecord, ThreadId, ThreadRelationship, ThreadShell, ThreadStatus,
    TurnItem, WorkspaceMode, narrow_runtime_mode,
};
use cgear_core::projection::ProjectionStore;
use cgear_core::{
    McpEnvInjection, McpSessionFactory, Orchestrator, PeerStore, ProviderRegistry, SettingsStore,
};
use cgear_provider_pi::{
    CGEAR_MCP_BEARER_TOKEN_ENV, CGEAR_MCP_URL_ENV, CGEAR_RUNTIME_MODE_ENV, PI_THINKING_LEVELS,
    is_pi_thinking_level, runtime_mode_env_value,
};
use serde_json::{Value, json};

use crate::auth::{random_hex, runtime_mode_from_str, runtime_mode_to_str, sha256_hex};
use crate::http_ws::{AppState, extract_bearer_token};
use crate::peer::{
    PeerForwardHeaders, find_active_peer_by_id_or_env, peer_dispatch_command, peer_get_projects,
    peer_get_thread_detail, record_peer_call_error, record_peer_health,
};

pub const MCP_PROTOCOL_VERSION: &str = "2025-06-18";
pub const MCP_TOOL_EXPOSURE_HEADER: &str = "x-cgear-mcp-tool-exposure";
const SUPPORTED_PROTOCOL_VERSIONS: &[&str] = &["2025-06-18", "2024-11-05"];
pub const MAX_TOOL_SEARCH_QUERY_CHARS: usize = 500;
pub const MAX_TOOL_SEARCH_RESULTS: usize = 10;
pub const MAX_PROXY_SCHEMA_BYTES: usize = 8_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum McpToolExposureMode {
    DeferredProxy,
    Full,
}

pub fn parse_tool_exposure_mode(headers: &HeaderMap) -> McpToolExposureMode {
    let Some(raw) = headers
        .get(MCP_TOOL_EXPOSURE_HEADER)
        .and_then(|v| v.to_str().ok())
    else {
        return McpToolExposureMode::DeferredProxy;
    };
    match raw.trim().to_ascii_lowercase().as_str() {
        "full" => McpToolExposureMode::Full,
        _ => McpToolExposureMode::DeferredProxy,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ToolExposure {
    Eager,
    Deferred,
}

#[derive(Debug, Clone, Copy)]
struct ToolSpec {
    name: &'static str,
    exposure: ToolExposure,
    /// Requires the calling thread's provider instance to be enabled and advertise
    /// `capabilities.tools.supports_mcp_tools`. `orchestrator_capabilities` stays readable.
    requires_mcp_instance: bool,
    /// Cannot be invoked via `tool_call`.
    is_meta: bool,
    /// Matches upstream T3 `hiddenFromSubagents` on watch tools.
    hidden_from_subagents: bool,
    /// Extra exact search terms matched by `tool_search`.
    search_aliases: &'static [&'static str],
}

const TOOL_SPECS: &[ToolSpec] = &[
    ToolSpec {
        name: "orchestrator_capabilities",
        exposure: ToolExposure::Eager,
        requires_mcp_instance: false,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "delegate_task",
        exposure: ToolExposure::Eager,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "task_status",
        exposure: ToolExposure::Eager,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "tool_search",
        exposure: ToolExposure::Eager,
        requires_mcp_instance: true,
        is_meta: true,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "tool_call",
        exposure: ToolExposure::Eager,
        requires_mcp_instance: true,
        is_meta: true,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "task_cancel",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "cgear_task_wake_policy",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "cgear_task_dispose",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "cgear_task_accept",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["accept", "acceptance", "verify", "evidence", "review"],
    },
    ToolSpec {
        name: "cgear_thread_list",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "cgear_thread_read",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "cgear_thread_import",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: true,
        search_aliases: &[],
    },
    ToolSpec {
        name: "cgear_thread_send",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "cgear_thread_interrupt",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "cgear_pending_request_list",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "cgear_pending_request_respond",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &[],
    },
    ToolSpec {
        name: "schedule_task",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["remind", "reminder", "reminders"],
    },
    ToolSpec {
        name: "list_scheduled_tasks",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["schedule", "cron", "reminder", "reminders"],
    },
    ToolSpec {
        name: "delete_scheduled_task",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["schedule", "cron", "reminder", "reminders"],
    },
    ToolSpec {
        name: "run_scheduled_task_now",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["schedule", "cron", "trigger"],
    },
    ToolSpec {
        name: "cgear_queue",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["queue", "queued", "steer", "reorder"],
    },
    ToolSpec {
        name: "cgear_thread_search",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["search", "find", "thread"],
    },
    ToolSpec {
        name: "cgear_thread_update",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["rename", "pin", "archive", "title"],
    },
    ToolSpec {
        name: "cgear_thread_organize",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["organize", "pin", "snooze", "unsnooze", "settle", "unsettle", "archive", "unread"],
    },
    ToolSpec {
        name: "cgear_thread_group",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["group", "ungroup", "folder", "organize"],
    },
    ToolSpec {
        name: "cgear_thread_configure",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["model", "config", "configure", "mode"],
    },
    ToolSpec {
        name: "cgear_thread_transfer",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["fork", "merge", "merge_back", "transfer"],
    },
    ToolSpec {
        name: "cgear_thread_fork",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["fork", "clone", "branch", "duplicate", "thread"],
    },
    ToolSpec {
        name: "cgear_thread_handoff",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["handoff", "peer", "move", "environment"],
    },
    ToolSpec {
        name: "cgear_environment_links",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["peer", "links", "environment", "machines"],
    },
    ToolSpec {
        name: "cgear_thread_force_stop",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["force", "stop", "kill", "hang"],
    },
    ToolSpec {
        name: "cgear_thread_wait",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["wait", "await", "settle", "run"],
    },
    ToolSpec {
        name: "cgear_background_wait",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["background", "wait", "tasks", "delegated"],
    },
    ToolSpec {
        name: "cgear_project_list",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["project", "projects"],
    },
    ToolSpec {
        name: "cgear_project_read",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["project", "projects"],
    },
    ToolSpec {
        name: "cgear_project_clone",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["project", "clone", "git", "repo", "repository"],
    },
    ToolSpec {
        name: "cgear_project_create",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["project", "create", "register", "add"],
    },
    ToolSpec {
        name: "cgear_project_update",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["project", "update", "rename", "edit"],
    },
    ToolSpec {
        name: "cgear_project_delete",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["project", "delete", "remove"],
    },
    ToolSpec {
        name: "cgear_worktree_list",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["worktree", "branches", "git"],
    },
    ToolSpec {
        name: "cgear_worktree_status",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["worktree", "status", "git"],
    },
    ToolSpec {
        name: "cgear_worktree_handoff",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["worktree", "handoff", "transfer", "move"],
    },
    ToolSpec {
        name: "create_threads",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["thread", "batch", "launch", "create"],
    },
    ToolSpec {
        name: "cgear_thread_launch",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["thread", "launch", "worktree", "create"],
    },
    ToolSpec {
        name: "cgear_submit_output",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["output", "schema", "structured", "submit"],
    },
    ToolSpec {
        name: "pull_request_create",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge"],
    },
    ToolSpec {
        name: "pull_request_read",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge", "diff", "checks", "comments"],
    },
    ToolSpec {
        name: "pull_request_list",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge", "list"],
    },
    ToolSpec {
        name: "pull_request_update",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge", "edit", "close", "reopen", "label", "draft", "ready"],
    },
    ToolSpec {
        name: "pull_request_respond",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge", "comment", "reply", "resolve", "thread"],
    },
    ToolSpec {
        name: "pull_request_review",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge", "approve", "review", "changes"],
    },
    ToolSpec {
        name: "pull_request_merge",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge", "merge", "squash", "rebase", "auto"],
    },
    ToolSpec {
        name: "read_pull_request_guide",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "guide", "review", "template", "contributing"],
    },
    ToolSpec {
        name: "write_pull_request_guides",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "guide", "review", "template", "write"],
    },
    ToolSpec {
        name: "link_pull_request",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge", "link"],
    },
    ToolSpec {
        name: "link_pull_requests",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge", "link"],
    },
    ToolSpec {
        name: "unlink_pull_request",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge", "unlink"],
    },
    ToolSpec {
        name: "unlink_pull_requests",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge", "unlink"],
    },
    ToolSpec {
        name: "list_thread_pull_requests",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["pr", "github", "forgejo", "forge", "list"],
    },
    ToolSpec {
        name: "ci_logs",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["github", "forgejo", "forge"],
    },
    ToolSpec {
        name: "ci_rerun",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["github", "forgejo", "forge"],
    },
    ToolSpec {
        name: "watch_pull_request",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: true,
        search_aliases: &["pr", "github", "forgejo", "forge", "watch"],
    },
    ToolSpec {
        name: "unwatch_pull_request",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: true,
        search_aliases: &["pr", "github", "forgejo", "forge", "unwatch", "watch"],
    },
    ToolSpec {
        name: "request_secret",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["secret", "password", "token", "api_key", "credential"],
    },
    ToolSpec {
        name: "cgear_mcp_servers_read",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["mcp", "mcp_server", "external_mcp", "tools"],
    },
    ToolSpec {
        name: "cgear_mcp_server_update",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: true,
        search_aliases: &["mcp", "mcp_server", "external_mcp", "tools"],
    },
    ToolSpec {
        name: "link_issue",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["issue", "issues", "github", "forgejo", "forge", "link"],
    },
    ToolSpec {
        name: "unlink_issue",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["issue", "issues", "github", "forgejo", "forge", "unlink"],
    },
    ToolSpec {
        name: "issue_read",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["issue", "issues", "github", "forgejo", "forge", "read"],
    },
    ToolSpec {
        name: "issue_list",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["issue", "issues", "github", "forgejo", "forge", "list"],
    },
    ToolSpec {
        name: "issue_create",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["issue", "issues", "github", "forgejo", "forge", "create", "new", "open"],
    },
    ToolSpec {
        name: "issue_update",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["issue", "issues", "github", "forgejo", "forge", "update", "edit", "close", "reopen", "label"],
    },
    ToolSpec {
        name: "issue_comment",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["issue", "issues", "github", "forgejo", "forge", "comment"],
    },
    ToolSpec {
        name: "preview_status",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["preview", "browser", "web", "dom", "screenshot", "console"],
    },
    ToolSpec {
        name: "preview_open",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["preview", "browser", "web", "dom", "screenshot", "console"],
    },
    ToolSpec {
        name: "preview_navigate",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["preview", "browser", "web", "dom", "screenshot", "console"],
    },
    ToolSpec {
        name: "preview_snapshot",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["preview", "browser", "web", "dom", "screenshot", "console"],
    },
    ToolSpec {
        name: "preview_click",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["preview", "browser", "web", "dom", "screenshot", "console"],
    },
    ToolSpec {
        name: "preview_type",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["preview", "browser", "web", "dom", "screenshot", "console"],
    },
    ToolSpec {
        name: "preview_screenshot",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["preview", "browser", "web", "dom", "screenshot", "console"],
    },
    ToolSpec {
        name: "preview_console",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["preview", "browser", "web", "dom", "screenshot", "console"],
    },
    ToolSpec {
        name: "cgear_attachment_prepare_upload",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["attachment", "attachments", "upload", "file", "image"],
    },
    ToolSpec {
        name: "cgear_attachment_discard",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["attachment", "attachments", "discard", "delete", "upload"],
    },
    ToolSpec {
        name: "cgear_thread_send_attachments",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["attachment", "attachments", "send", "thread", "upload", "image"],
    },
    ToolSpec {
        name: "html_preview",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["html", "preview", "render", "chart", "diagram", "visual"],
    },
    ToolSpec {
        name: "html_render",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["html", "render", "preview", "screenshot", "png", "visual"],
    },
    ToolSpec {
        name: "delegate_candidates",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: true,
        search_aliases: &["arena", "candidate", "winner"],
    },
    ToolSpec {
        name: "promote_candidate",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: true,
        search_aliases: &["arena", "candidate", "winner"],
    },
    ToolSpec {
        name: "cgear_topic_get",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["topic", "brief", "lead", "summary", "projects"],
    },
    ToolSpec {
        name: "cgear_topic_memory_list",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["topic", "memory", "list", "constraints", "decisions"],
    },
    ToolSpec {
        name: "cgear_topic_memory_get",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["topic", "memory", "get", "history", "slug"],
    },
    ToolSpec {
        name: "cgear_topic_memory_upsert",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: true,
        search_aliases: &["topic", "memory", "upsert", "create", "update"],
    },
    ToolSpec {
        name: "cgear_topic_memory_supersede",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: true,
        search_aliases: &["topic", "memory", "supersede", "replace", "obsolete"],
    },
    ToolSpec {
        name: "cgear_topic_thread_find",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["topic", "thread", "search", "recall", "issue", "pr", "file"],
    },
    ToolSpec {
        name: "cgear_topic_thread_read",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["topic", "thread", "read", "item", "history", "rollover"],
    },
    ToolSpec {
        name: "cgear_topic_ask",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: true,
        search_aliases: &["topic", "ask", "cross-topic", "question", "lead", "summary"],
    },
    ToolSpec {
        name: "cgear_topic_handoff",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: true,
        search_aliases: &["topic", "handoff", "cross-topic", "task", "delegate", "reply"],
    },
    ToolSpec {
        name: "cgear_task_context_get",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["task", "context", "request", "constraints", "requirements", "user"],
    },
    ToolSpec {
        name: "cgear_git_status",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["git", "status", "branch", "dirty", "untracked", "worktree"],
    },
    ToolSpec {
        name: "cgear_git_diff",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["git", "diff", "stat", "patch", "changes", "worktree"],
    },
    ToolSpec {
        name: "cgear_git_log",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["git", "log", "commits", "history", "worktree"],
    },
    ToolSpec {
        name: "cgear_file_read",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["file", "read", "repo", "source", "code", "inspect"],
    },
    ToolSpec {
        name: "cgear_file_search",
        exposure: ToolExposure::Deferred,
        requires_mcp_instance: true,
        is_meta: false,
        hidden_from_subagents: false,
        search_aliases: &["file", "search", "grep", "find", "repo", "code", "paths", "inspect"],
    },
];

fn find_tool_spec(name: &str) -> Option<&'static ToolSpec> {
    TOOL_SPECS.iter().find(|spec| spec.name == name)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InstanceToolStatus {
    Ready,
    Disabled,
    McpUnsupported,
    Unregistered,
}

impl InstanceToolStatus {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Disabled => "disabled",
            Self::McpUnsupported => "mcp_unsupported",
            Self::Unregistered => "unregistered",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ThreadToolRole {
    Normal,
    BlindWorker,
    TopicLead {
        topic_id: cgear_contracts::TopicId,
    },
    TopicWorker {
        topic_id: cgear_contracts::TopicId,
        lead_thread_id: ThreadId,
    },
}

/// Default-deny allowlist for a human-requested re-summarize run: reading
/// persisted results and Topic state, never dispatching or messaging Workers.
const RESULT_RECOVERY_ALLOWED_TOOLS: &[&str] = &[
    "orchestrator_capabilities",
    "tool_search",
    "tool_call",
    "task_status",
    "cgear_thread_list",
    "cgear_thread_read",
    "cgear_thread_search",
    "cgear_topic_get",
    "cgear_topic_memory_list",
    "cgear_topic_memory_get",
    "cgear_topic_thread_find",
    "cgear_topic_thread_read",
];

/// Default-deny allowlist for a target Lead run answering an incoming cross-Topic ask:
/// read-only access to its own Topic Brief, Memory, and history. No delegation, no
/// Memory mutations, and no nested cross-Topic asks.
const TOPIC_ASK_ALLOWED_TOOLS: &[&str] = &[
    "orchestrator_capabilities",
    "tool_search",
    "tool_call",
    "cgear_topic_get",
    "cgear_topic_memory_list",
    "cgear_topic_memory_get",
    "cgear_topic_thread_find",
    "cgear_topic_thread_read",
];

/// Default-deny minimal MCP allowlist for `contextPolicy: "blind"` sessions.
/// Blocks all thread listing, search, history reads, topic reads/writes, project reads,
/// delegation, thread creation, and pending request inspection.
const BLIND_WORKER_ALLOWED_TOOLS: &[&str] = &[
    "cgear_submit_output",
    "cgear_task_context_get",
    "tool_search",
    "tool_call",
];

const TOPIC_WORKER_BLOCKED_TOOLS: &[&str] = &[
    "delegate_task",
    "create_threads",
    "cgear_thread_launch",
    "cgear_thread_fork",
    "cgear_thread_transfer",
    "cgear_thread_import",
    "cgear_worktree_handoff",
    "cgear_pending_request_respond",
    "schedule_task",
    "list_scheduled_tasks",
    "delete_scheduled_task",
    "run_scheduled_task_now",
];

const TOPIC_READ_TOOL_NAMES: &[&str] = &[
    "cgear_topic_get",
    "cgear_topic_memory_list",
    "cgear_topic_memory_get",
    "cgear_topic_thread_find",
];

const TOPIC_WRITE_TOOL_NAMES: &[&str] = &[
    "delegate_candidates",
    "promote_candidate",
    "cgear_topic_memory_upsert",
    "cgear_topic_memory_supersede",
    "cgear_topic_ask",
    "cgear_topic_handoff",
];

/// Read-only repository, PR, and Issue tools exposed eagerly to Topic Lead sessions.
const TOPIC_LEAD_READONLY_REPO_TOOLS: &[&str] = &[
    "cgear_git_status",
    "cgear_git_diff",
    "cgear_git_log",
    "cgear_file_read",
    "cgear_file_search",
    "pull_request_read",
    "pull_request_list",
    "issue_read",
    "issue_list",
];

/// Single-point MCP allowlist for Topic Lead coordinator sessions.
/// Covers direct `tools/call`, `tool_call` proxy, `tools/list`, and `tool_search`.
const TOPIC_LEAD_ALLOWED_TOOLS: &[&str] = &[
    "orchestrator_capabilities",
    "delegate_task",
    "task_status",
    "task_cancel",
    "cgear_task_wake_policy",
    "cgear_task_dispose",
    "cgear_task_accept",
    "tool_search",
    "tool_call",
    "delegate_candidates",
    "promote_candidate",
    "cgear_topic_get",
    "cgear_topic_memory_list",
    "cgear_topic_memory_get",
    "cgear_topic_memory_upsert",
    "cgear_topic_memory_supersede",
    "cgear_topic_thread_find",
    "cgear_topic_thread_read",
    "cgear_topic_ask",
    "cgear_topic_handoff",
    "cgear_git_status",
    "cgear_git_diff",
    "cgear_git_log",
    "cgear_file_read",
    "cgear_file_search",
    "cgear_thread_list",
    "cgear_thread_read",
    "cgear_thread_send",
    "cgear_thread_interrupt",
    "cgear_thread_wait",
    "cgear_background_wait",
    "cgear_thread_search",
    "cgear_thread_organize",
    "cgear_thread_update",
    "cgear_attachment_prepare_upload",
    "cgear_attachment_discard",
    "cgear_thread_send_attachments",
    "html_preview",
    "html_render",
    "preview_status",
    "preview_open",
    "preview_navigate",
    "preview_snapshot",
    "preview_click",
    "preview_type",
    "preview_screenshot",
    "preview_console",
    "schedule_task",
    "list_scheduled_tasks",
    "delete_scheduled_task",
    "run_scheduled_task_now",
    "cgear_pending_request_list",
    "cgear_pending_request_respond",
    "cgear_project_list",
    "cgear_project_read",
    "cgear_worktree_list",
    "cgear_worktree_status",
    "cgear_worktree_handoff",
    "cgear_environment_links",
    "pull_request_read",
    "pull_request_list",
    "pull_request_update",
    "pull_request_respond",
    "pull_request_review",
    "pull_request_merge",
    "read_pull_request_guide",
    "list_thread_pull_requests",
    "link_pull_request",
    "link_pull_requests",
    "unlink_pull_request",
    "unlink_pull_requests",
    "watch_pull_request",
    "unwatch_pull_request",
    "ci_logs",
    "ci_rerun",
    "issue_read",
    "issue_list",
    "issue_create",
    "issue_update",
    "issue_comment",
    "link_issue",
    "unlink_issue",
];

#[derive(Debug, Clone)]
struct ResolvedToolAccess {
    orchestrator_v2: bool,
    instance_id: Option<ProviderInstanceId>,
    instance_status: InstanceToolStatus,
    is_subagent: bool,
    role: ThreadToolRole,
    result_recovery: bool,
    topic_ask: bool,
}

impl ResolvedToolAccess {
    fn unavailability_reason(&self, spec: &ToolSpec) -> Option<String> {
        if !self.orchestrator_v2 && matches!(spec.name, "delegate_candidates" | "promote_candidate") {
            return Some("Arena requires Orchestrator v2 with LayerFS enabled in Settings.".into());
        }
        if spec.requires_mcp_instance {
            match self.instance_status {
                InstanceToolStatus::Disabled => {
                    let instance = self
                        .instance_id
                        .as_ref()
                        .map_or("unknown", ProviderInstanceId::as_str);
                    return Some(format!(
                        "Provider instance `{instance}` is disabled; tool `{}` is unavailable.",
                        spec.name
                    ));
                }
                InstanceToolStatus::McpUnsupported => {
                    let instance = self
                        .instance_id
                        .as_ref()
                        .map_or("unknown", ProviderInstanceId::as_str);
                    return Some(format!(
                        "Provider instance `{instance}` does not advertise MCP tool support; tool `{}` is unavailable.",
                        spec.name
                    ));
                }
                InstanceToolStatus::Unregistered => {
                    return Some(format!(
                        "Provider instance is not registered; tool `{}` is unavailable.",
                        spec.name
                    ));
                }
                InstanceToolStatus::Ready => {}
            }
        }
        if spec.hidden_from_subagents && self.is_subagent {
            return Some(format!(
                "Tool `{}` is not available to delegated subagent threads.",
                spec.name
            ));
        }
        if TOPIC_WRITE_TOOL_NAMES.contains(&spec.name)
            && !matches!(self.role, ThreadToolRole::TopicLead { .. })
        {
            return Some(format!(
                "Tool `{}` is only available to Topic Lead coordinator sessions.",
                spec.name
            ));
        }
        if TOPIC_READ_TOOL_NAMES.contains(&spec.name)
            && !matches!(
                self.role,
                ThreadToolRole::TopicLead { .. } | ThreadToolRole::TopicWorker { .. }
            )
        {
            return Some(format!(
                "Tool `{}` is only available to Topic Lead or Topic Worker sessions.",
                spec.name
            ));
        }
        if matches!(self.role, ThreadToolRole::BlindWorker)
            && !BLIND_WORKER_ALLOWED_TOOLS.contains(&spec.name)
        {
            return Some(format!(
                "Tool `{}` is blocked for blind context-policy sessions (default-deny).",
                spec.name
            ));
        }
        if self.result_recovery && !RESULT_RECOVERY_ALLOWED_TOOLS.contains(&spec.name) {
            return Some(format!(
                "Tool `{}` is blocked while re-summarizing: report the persisted results without starting or messaging Workers.",
                spec.name
            ));
        }
        if self.topic_ask && !TOPIC_ASK_ALLOWED_TOOLS.contains(&spec.name) {
            return Some(format!(
                "Tool `{}` is blocked while answering a cross-Topic ask: only read-only access to this Topic is allowed.",
                spec.name
            ));
        }
        if matches!(self.role, ThreadToolRole::TopicLead { .. })
            && !TOPIC_LEAD_ALLOWED_TOOLS.contains(&spec.name)
        {
            return Some(format!(
                "Tool `{}` is blocked for Topic Lead coordinator sessions.",
                spec.name
            ));
        }
        if matches!(self.role, ThreadToolRole::TopicWorker { .. })
            && TOPIC_WORKER_BLOCKED_TOOLS.contains(&spec.name)
        {
            return Some(format!(
                "Tool `{}` is blocked for Topic Worker sessions.",
                spec.name
            ));
        }
        None
    }

    fn is_available(&self, spec: &ToolSpec) -> bool {
        self.unavailability_reason(spec).is_none()
    }
}

/// High-frequency tools always exposed by `tools/list`.
pub const EAGER_TOOL_NAMES: &[&str] = &[
    "orchestrator_capabilities",
    "delegate_task",
    "task_status",
    "tool_search",
    "tool_call",
];

/// Tools discovered through `tool_search` and invoked through `tool_call` (or directly).
pub const DEFERRED_TOOL_NAMES: &[&str] = &[
    "task_cancel",
    "cgear_task_wake_policy",
    "cgear_task_dispose",
    "cgear_task_accept",
    "cgear_thread_list",
    "cgear_thread_read",
    "cgear_thread_import",
    "cgear_thread_send",
    "cgear_thread_interrupt",
    "cgear_pending_request_list",
    "cgear_pending_request_respond",
    "schedule_task",
    "list_scheduled_tasks",
    "delete_scheduled_task",
    "run_scheduled_task_now",
    "cgear_queue",
    "cgear_thread_search",
    "cgear_thread_update",
    "cgear_thread_organize",
    "cgear_thread_group",
    "cgear_thread_configure",
    "cgear_thread_transfer",
    "cgear_thread_fork",
    "cgear_thread_handoff",
    "cgear_environment_links",
    "cgear_thread_force_stop",
    "cgear_thread_wait",
    "cgear_background_wait",
    "cgear_project_list",
    "cgear_project_read",
    "cgear_project_clone",
    "cgear_project_create",
    "cgear_project_update",
    "cgear_project_delete",
    "cgear_worktree_list",
    "cgear_worktree_status",
    "cgear_worktree_handoff",
    "create_threads",
    "cgear_thread_launch",
    "cgear_submit_output",
    "pull_request_create",
    "pull_request_read",
    "pull_request_list",
    "pull_request_update",
    "pull_request_respond",
    "pull_request_review",
    "pull_request_merge",
    "read_pull_request_guide",
    "write_pull_request_guides",
    "link_pull_request",
    "link_pull_requests",
    "unlink_pull_request",
    "unlink_pull_requests",
    "list_thread_pull_requests",
    "ci_logs",
    "ci_rerun",
    "watch_pull_request",
    "unwatch_pull_request",
    "request_secret",
    "cgear_mcp_servers_read",
    "cgear_mcp_server_update",
    "link_issue",
    "unlink_issue",
    "issue_read",
    "issue_list",
    "issue_create",
    "issue_update",
    "issue_comment",
    "preview_status",
    "preview_open",
    "preview_navigate",
    "preview_snapshot",
    "preview_click",
    "preview_type",
    "preview_screenshot",
    "preview_console",
    "cgear_attachment_prepare_upload",
    "cgear_attachment_discard",
    "cgear_thread_send_attachments",
    "html_preview",
    "html_render",
    "delegate_candidates",
    "promote_candidate",
    "cgear_topic_get",
    "cgear_topic_memory_list",
    "cgear_topic_memory_get",
    "cgear_topic_memory_upsert",
    "cgear_topic_memory_supersede",
    "cgear_topic_thread_find",
    "cgear_topic_thread_read",
    "cgear_topic_ask",
    "cgear_topic_handoff",
    "cgear_task_context_get",
    "cgear_git_status",
    "cgear_git_diff",
    "cgear_git_log",
    "cgear_file_read",
    "cgear_file_search",
];

/// Every callable MCP tool name, eager and deferred.
pub const TOOL_NAMES: &[&str] = &[
    "orchestrator_capabilities",
    "delegate_task",
    "task_status",
    "tool_search",
    "tool_call",
    "task_cancel",
    "cgear_task_wake_policy",
    "cgear_task_dispose",
    "cgear_task_accept",
    "cgear_thread_list",
    "cgear_thread_read",
    "cgear_thread_import",
    "cgear_thread_send",
    "cgear_thread_interrupt",
    "cgear_pending_request_list",
    "cgear_pending_request_respond",
    "schedule_task",
    "list_scheduled_tasks",
    "delete_scheduled_task",
    "run_scheduled_task_now",
    "cgear_queue",
    "cgear_thread_search",
    "cgear_thread_update",
    "cgear_thread_organize",
    "cgear_thread_group",
    "cgear_thread_configure",
    "cgear_thread_transfer",
    "cgear_thread_fork",
    "cgear_thread_handoff",
    "cgear_environment_links",
    "cgear_thread_force_stop",
    "cgear_thread_wait",
    "cgear_background_wait",
    "cgear_project_list",
    "cgear_project_read",
    "cgear_project_clone",
    "cgear_project_create",
    "cgear_project_update",
    "cgear_project_delete",
    "cgear_worktree_list",
    "cgear_worktree_status",
    "cgear_worktree_handoff",
    "create_threads",
    "cgear_thread_launch",
    "cgear_submit_output",
    "pull_request_create",
    "pull_request_read",
    "pull_request_list",
    "pull_request_update",
    "pull_request_respond",
    "pull_request_review",
    "pull_request_merge",
    "read_pull_request_guide",
    "write_pull_request_guides",
    "link_pull_request",
    "link_pull_requests",
    "unlink_pull_request",
    "unlink_pull_requests",
    "list_thread_pull_requests",
    "ci_logs",
    "ci_rerun",
    "watch_pull_request",
    "unwatch_pull_request",
    "request_secret",
    "cgear_mcp_servers_read",
    "cgear_mcp_server_update",
    "link_issue",
    "unlink_issue",
    "issue_read",
    "issue_list",
    "issue_create",
    "issue_update",
    "issue_comment",
    "preview_status",
    "preview_open",
    "preview_navigate",
    "preview_snapshot",
    "preview_click",
    "preview_type",
    "preview_screenshot",
    "preview_console",
    "cgear_attachment_prepare_upload",
    "cgear_attachment_discard",
    "cgear_thread_send_attachments",
    "html_preview",
    "html_render",
    "delegate_candidates",
    "promote_candidate",
    "cgear_topic_get",
    "cgear_topic_memory_list",
    "cgear_topic_memory_get",
    "cgear_topic_memory_upsert",
    "cgear_topic_memory_supersede",
    "cgear_topic_thread_find",
    "cgear_topic_thread_read",
    "cgear_topic_ask",
    "cgear_topic_handoff",
    "cgear_task_context_get",
    "cgear_git_status",
    "cgear_git_diff",
    "cgear_git_log",
    "cgear_file_read",
    "cgear_file_search",
];

/// Builds the loopback endpoint injected into provider sessions.
pub fn mcp_endpoint(addr: SocketAddr) -> String {
    let host = if addr.ip().is_unspecified() {
        "127.0.0.1".to_owned()
    } else if addr.is_ipv6() {
        format!("[{}]", addr.ip())
    } else {
        addr.ip().to_string()
    };
    format!("http://{host}:{}/mcp", addr.port())
}

/// Scope attached to a thread's epoch-bound MCP credential, updated per active run.
#[derive(Debug, Clone)]
pub struct McpRunScope {
    pub parent_thread_id: ThreadId,
    pub parent_run_id: RunId,
    pub session_epoch: u64,
    pub effective_runtime_mode: RuntimeMode,
    pub active: bool,
}

#[derive(Default)]
struct McpRegistryState {
    /// Keyed by SHA-256 hex of bearer token.
    sessions: HashMap<String, McpRunScope>,
    /// Persistent bearer token per (thread, session_epoch) so reused processes stay valid
    /// within an epoch while rollover immediately rotates and revokes old-epoch credentials.
    thread_tokens: HashMap<ThreadId, (u64, String)>,
}

#[derive(Clone)]
pub struct McpSessionRegistry {
    orchestrator: Orchestrator,
    endpoint: String,
    state: std::sync::Arc<Mutex<McpRegistryState>>,
}

impl McpSessionRegistry {
    pub fn new(orchestrator: Orchestrator, endpoint: impl Into<String>) -> Self {
        Self {
            orchestrator,
            endpoint: endpoint.into(),
            state: std::sync::Arc::new(Mutex::new(McpRegistryState::default())),
        }
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    pub fn resolve(&self, token: &str) -> Option<McpRunScope> {
        let token = token.trim();
        if token.is_empty() {
            return None;
        }
        let key = sha256_hex(token);
        let snapshot = {
            let state = self.state.lock().expect("mcp sessions mutex poisoned");
            state.sessions.get(&key).filter(|s| s.active).cloned()?
        };

        // Re-validate against persisted thread/run state without holding both locks at once.
        let live_mode = {
            let db = self.orchestrator.db().lock().expect("database mutex poisoned");
            let thread = ProjectionStore::get_thread_shell(db.connection(), &snapshot.parent_thread_id)
                .ok()
                .flatten();
            let run = ProjectionStore::get_run(db.connection(), &snapshot.parent_run_id)
                .ok()
                .flatten();
            match (thread, run) {
                (Some(thread), Some(run))
                    if thread.archived_at.is_none()
                        && thread.session_epoch == snapshot.session_epoch
                        && thread.active_run_id.as_ref() == Some(&snapshot.parent_run_id)
                        && run.thread_id == snapshot.parent_thread_id
                        && run.status.is_active() =>
                {
                    Some(narrow_runtime_mode(
                        snapshot.effective_runtime_mode,
                        narrow_runtime_mode(thread.runtime_mode, run.runtime_mode),
                    ))
                }
                _ => None,
            }
        };

        let mut state = self.state.lock().expect("mcp sessions mutex poisoned");
        let entry = state.sessions.get_mut(&key)?;
        if !entry.active || entry.parent_run_id != snapshot.parent_run_id {
            // A newer run replaced this entry while we checked the DB; never clobber it.
            return None;
        }
        match live_mode {
            Some(effective_runtime_mode) => Some(McpRunScope {
                effective_runtime_mode,
                ..entry.clone()
            }),
            None => {
                entry.active = false;
                None
            }
        }
    }

    pub fn active_count(&self) -> usize {
        self.state
            .lock()
            .expect("mcp sessions mutex poisoned")
            .sessions
            .values()
            .filter(|s| s.active)
            .count()
    }

    pub fn revoke_run_token(&self, run_id: &RunId) {
        let mut state = self.state.lock().expect("mcp sessions mutex poisoned");
        for scope in state.sessions.values_mut() {
            if &scope.parent_run_id == run_id {
                scope.active = false;
            }
        }
    }

    pub fn revoke_thread(&self, thread_id: &ThreadId) {
        let mut state = self.state.lock().expect("mcp sessions mutex poisoned");
        if let Some((_, token)) = state.thread_tokens.remove(thread_id) {
            state.sessions.remove(&sha256_hex(&token));
        }
        state
            .sessions
            .retain(|_, scope| &scope.parent_thread_id != thread_id);
    }
}

#[async_trait]
impl McpSessionFactory for McpSessionRegistry {
    fn revoke_thread(&self, thread_id: &ThreadId) {
        McpSessionRegistry::revoke_thread(self, thread_id);
    }

    async fn prepare_run(&self, thread_id: &ThreadId, run_id: &RunId) -> Result<McpEnvInjection> {
        // Keep validation and publication ordered with the archive/delete transaction.
        let (run, token) = {
            let db = self.orchestrator.db().lock().expect("database mutex poisoned");
            let thread = ProjectionStore::get_thread_shell(db.connection(), thread_id)?
                .context("thread missing while preparing MCP session")?;
            let run = ProjectionStore::get_run(db.connection(), run_id)?
                .context("run missing while preparing MCP session")?;
            anyhow::ensure!(
                thread.archived_at.is_none() && thread.active_run_id.as_ref() == Some(run_id)
                    && &run.thread_id == thread_id && run.status.is_active(),
                "MCP session requires the active run of an unarchived thread"
            );
            let mut state = self.state.lock().expect("mcp sessions mutex poisoned");
            let current_epoch = thread.session_epoch;
            let token = match state.thread_tokens.get(&run.thread_id) {
                Some((stored_epoch, existing_token)) if *stored_epoch == current_epoch => {
                    existing_token.clone()
                }
                _ => {
                    // Epoch rolled over (or first token): revoke any previous epoch tokens
                    // for this thread before minting a fresh epoch-bound credential.
                    if let Some((_, old_token)) = state.thread_tokens.remove(&run.thread_id) {
                        state.sessions.remove(&sha256_hex(&old_token));
                    }
                    state.sessions.retain(|_, scope| {
                        scope.parent_thread_id != run.thread_id
                            || scope.session_epoch == current_epoch
                    });
                    let fresh = random_hex(32);
                    state
                        .thread_tokens
                        .insert(run.thread_id.clone(), (current_epoch, fresh.clone()));
                    fresh
                }
            };
            let key = sha256_hex(&token);
            state.sessions.insert(
                key,
                McpRunScope {
                    parent_thread_id: run.thread_id.clone(),
                    parent_run_id: run.id.clone(),
                    session_epoch: current_epoch,
                    effective_runtime_mode: run.runtime_mode,
                    active: true,
                },
            );
            (run, token)
        };

        let mut env = BTreeMap::new();
        env.insert(CGEAR_MCP_URL_ENV.to_owned(), self.endpoint.clone());
        env.insert(CGEAR_MCP_BEARER_TOKEN_ENV.to_owned(), token);
        env.insert(
            CGEAR_RUNTIME_MODE_ENV.to_owned(),
            runtime_mode_env_value(run.runtime_mode).to_owned(),
        );
        Ok(McpEnvInjection { env })
    }

    async fn revoke_run(&self, run_id: &RunId) {
        self.revoke_run_token(run_id);
    }
}

#[derive(Debug, Clone)]
pub struct McpToolError {
    pub code: String,
    pub message: String,
}

impl McpToolError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid_request", message)
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self::new("not_found", message)
    }

    fn forbidden(message: impl Into<String>) -> Self {
        Self::new("forbidden", message)
    }

    fn internal(message: impl Into<String>) -> Self {
        Self::new("internal_error", message)
    }
}

pub struct OrchestratorMcpService {
    orchestrator: Orchestrator,
    registry: ProviderRegistry,
    scope: McpRunScope,
    peer_attention: crate::peer_attention::Relays,
    http_client: crate::peer_http::PeerHttpClient,
    pr_watcher: crate::pr_watcher::PrWatcher,
    workspace_gates: crate::workspace_api::WorkspaceGates,
    pty_manager: Option<std::sync::Arc<cgear_workspace::PtyManager>>,
    secret_requests: Option<crate::secret_requests::SecretRequestManager>,
    preview_browser: Option<crate::preview_browser::PreviewBrowserManager>,
    attachment_store: Option<std::sync::Arc<cgear_core::AttachmentStore>>,
    projects_root: Option<std::path::PathBuf>,
    internal_paths: Option<crate::workspace_api::ServerInternalPaths>,
}

impl OrchestratorMcpService {
    pub fn new(orchestrator: Orchestrator, registry: ProviderRegistry, scope: McpRunScope) -> Self {
        Self {
            orchestrator,
            registry,
            scope,
            peer_attention: Default::default(),
            http_client: crate::peer::build_http_client(),
            pr_watcher: crate::pr_watcher::PrWatcher::new(),
            workspace_gates: crate::workspace_api::WorkspaceGates::default(),
            pty_manager: None,
            secret_requests: None,
            preview_browser: None,
            attachment_store: None,
            projects_root: None,
            internal_paths: None,
        }
    }

    pub(crate) fn with_internal_paths(
        mut self,
        internal_paths: crate::workspace_api::ServerInternalPaths,
    ) -> Self {
        self.internal_paths = Some(internal_paths);
        self
    }

    pub fn with_projects_root(mut self, projects_root: std::path::PathBuf) -> Self {
        self.projects_root = Some(projects_root);
        self
    }

    pub fn with_preview_browser(
        mut self,
        preview_browser: crate::preview_browser::PreviewBrowserManager,
        attachment_store: std::sync::Arc<cgear_core::AttachmentStore>,
    ) -> Self {
        self.preview_browser = Some(preview_browser);
        self.attachment_store = Some(attachment_store);
        self
    }

    pub fn with_secret_requests(
        mut self,
        secret_requests: crate::secret_requests::SecretRequestManager,
    ) -> Self {
        self.secret_requests = Some(secret_requests);
        self
    }

    fn with_peer_attention(mut self, relays: crate::peer_attention::Relays) -> Self {
        self.peer_attention = relays;
        self
    }

    pub fn with_http_client(mut self, client: crate::peer_http::PeerHttpClient) -> Self {
        self.http_client = client;
        self
    }

    pub fn with_pr_watcher(mut self, pr_watcher: crate::pr_watcher::PrWatcher) -> Self {
        self.pr_watcher = pr_watcher;
        self
    }

    pub(crate) fn with_handoff_runtime(
        mut self,
        workspace_gates: crate::workspace_api::WorkspaceGates,
        pty_manager: std::sync::Arc<cgear_workspace::PtyManager>,
    ) -> Self {
        self.workspace_gates = workspace_gates;
        self.pty_manager = Some(pty_manager);
        self
    }

    fn resolve_tool_access(&self) -> Result<ResolvedToolAccess, McpToolError> {
        let (instance_id, is_subagent, role, result_recovery, topic_ask) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let thread = ProjectionStore::get_thread_shell(conn, &self.scope.parent_thread_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            let run = ProjectionStore::get_run(conn, &self.scope.parent_run_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?;
            let is_subagent = thread.as_ref().is_some_and(|t| {
                t.lineage.relationship_to_parent == Some(ThreadRelationship::Subagent)
            });
            let role = if thread
                .as_ref()
                .is_some_and(|t| t.context_policy == cgear_contracts::ThreadContextPolicy::Blind)
            {
                ThreadToolRole::BlindWorker
            } else {
                match ProjectionStore::get_topic_by_lead_thread_id(
                    conn,
                    &self.scope.parent_thread_id,
                )
                .map_err(|e| McpToolError::internal(e.to_string()))?
                {
                    Some(topic) => ThreadToolRole::TopicLead { topic_id: topic.id },
                    None => {
                        if let Some(parent_id) = thread
                            .as_ref()
                            .filter(|t| !t.side_chat)
                            .and_then(|t| t.lineage.parent_thread_id.as_ref())
                            && let Some(parent_topic) =
                                ProjectionStore::get_topic_by_lead_thread_id(conn, parent_id)
                                    .map_err(|e| McpToolError::internal(e.to_string()))?
                        {
                            ThreadToolRole::TopicWorker {
                                topic_id: parent_topic.id,
                                lead_thread_id: parent_id.clone(),
                            }
                        } else if let Some(source_topic_id) = thread
                            .as_ref()
                            .and_then(|t| t.link_origin.as_ref())
                            .and_then(|o| o.source_topic_id.as_ref())
                        {
                            ThreadToolRole::TopicWorker {
                                topic_id: source_topic_id.clone(),
                                lead_thread_id: self.scope.parent_thread_id.clone(),
                            }
                        } else {
                            ThreadToolRole::Normal
                        }
                    }
                }
            };
            let instance_id = run
                .map(|r| r.provider_instance_id)
                .or_else(|| thread.map(|t| t.provider_instance_id));
            let result_recovery = cgear_core::is_result_recovery_run(
                conn,
                &self.scope.parent_thread_id,
                &self.scope.parent_run_id,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?;
            let topic_ask = cgear_core::is_topic_ask_run(
                conn,
                &self.scope.parent_thread_id,
                &self.scope.parent_run_id,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?;
            (instance_id, is_subagent, role, result_recovery, topic_ask)
        };
        let instance_status = match instance_id
            .as_ref()
            .and_then(|id| self.registry.get(id))
        {
            Some(entry) if !entry.enabled => InstanceToolStatus::Disabled,
            Some(entry) if !entry.adapter.capabilities().tools.supports_mcp_tools => {
                InstanceToolStatus::McpUnsupported
            }
            Some(_) => InstanceToolStatus::Ready,
            None => InstanceToolStatus::Unregistered,
        };
        Ok(ResolvedToolAccess {
            orchestrator_v2: self.is_orchestrator_v2_enabled(),
            instance_id,
            instance_status,
            is_subagent,
            role,
            result_recovery,
            topic_ask,
        })
    }

    fn ensure_tool_available(
        &self,
        access: &ResolvedToolAccess,
        name: &str,
    ) -> Result<&'static ToolSpec, McpToolError> {
        let spec = find_tool_spec(name)
            .ok_or_else(|| McpToolError::new("unknown_tool", format!("Unknown tool: {name}")))?;
        if let Some(reason) = access.unavailability_reason(spec) {
            return Err(McpToolError::new("tool_unavailable", reason));
        }
        Ok(spec)
    }

    /// Returns the eager MCP tool definitions currently available for this run scope and live instance capabilities.
    pub fn list_tools(&self) -> Vec<Value> {
        self.list_tools_for_mode(McpToolExposureMode::DeferredProxy)
    }

    fn is_orchestrator_v2_enabled(&self) -> bool {
        if !self.orchestrator.workspace_backend().is_some_and(|backend| {
            backend.has_backend(cgear_contracts::WorkspaceBackendKind::Layerfs)
        }) {
            return false;
        }
        let Ok(db) = self.orchestrator.db().lock() else {
            return false;
        };
        cgear_core::SettingsStore::get_server_settings(db.connection())
            .is_ok_and(|s| s.orchestrator_mode == cgear_contracts::OrchestratorMode::V2)
    }

    /// Returns MCP tool definitions for the requested exposure mode.
    /// `Full` exposes every enabled tool directly; `DeferredProxy` exposes only eager tools.
    pub fn list_tools_for_mode(&self, mode: McpToolExposureMode) -> Vec<Value> {
        let Ok(access) = self.resolve_tool_access() else {
            return definitions_for(&["orchestrator_capabilities"]);
        };
        let orchestrator_v2 = access.orchestrator_v2;
        all_tool_definitions()
            .into_iter()
            .filter(|tool| {
                tool.get("name")
                    .and_then(Value::as_str)
                    .and_then(find_tool_spec)
                    .is_some_and(|spec| {
                        let eager_for_lead = matches!(access.role, ThreadToolRole::TopicLead { .. })
                            && (TOPIC_READ_TOOL_NAMES.contains(&spec.name)
                                || TOPIC_WRITE_TOOL_NAMES.contains(&spec.name)
                                || TOPIC_LEAD_READONLY_REPO_TOOLS.contains(&spec.name)
                                || spec.name == "task_cancel");
                        let eager_for_blind = matches!(access.role, ThreadToolRole::BlindWorker)
                            && spec.name == "cgear_submit_output";
                        access.is_available(spec)
                            && (mode == McpToolExposureMode::Full
                                || spec.exposure == ToolExposure::Eager
                                || eager_for_lead
                                || eager_for_blind)
                    })
            })
            .map(|mut tool| {
                if orchestrator_v2
                    && tool.get("name").and_then(Value::as_str) == Some("delegate_task")
                    && let Some(props) = tool
                        .get_mut("inputSchema")
                        .and_then(|s| s.get_mut("properties"))
                        .and_then(Value::as_object_mut)
                {
                    props.insert(
                        "fromSnapshot".to_owned(),
                        json!({
                            "type": "object",
                            "description": "Orchestrator v2 + LayerFS only: mount the new Worker workspace directly from a same-project, same-Topic snapshot commit.",
                            "properties": {
                                "threadId": { "type": "string", "description": "Source thread id in the same project and Topic/lineage scope." },
                                "checkpointId": { "type": "string", "description": "Optional checkpoint id belonging to threadId." },
                                "layerfsCommitId": { "type": "string", "description": "Optional known LayerFS commit id recorded for threadId." }
                            },
                            "required": ["threadId"],
                            "additionalProperties": false
                        }),
                    );
                }
                tool
            })
            .collect()
    }

    pub async fn call_tool(&self, name: &str, args: &Value) -> Result<Value, McpToolError> {
        if find_tool_spec(name).is_none() {
            return Err(McpToolError::new(
                "unknown_tool",
                format!("Unknown tool: {name}"),
            ));
        }
        let access = self.resolve_tool_access()?;
        self.ensure_tool_available(&access, name)?;
        if name == "tool_call" {
            let (target_name, target_args) = resolve_tool_call(args)?;
            self.ensure_tool_available(&access, &target_name)?;
            return self
                .dispatch_tool(&target_name, &target_args, &access)
                .await
                .map_err(|mut err| {
                    if err.code == "invalid_request"
                        && let Some(schema) = tool_input_schema(&target_name)
                    {
                        err.message = format!(
                            "{}\nExpected inputSchema: {}",
                            err.message,
                            schema
                        );
                    }
                    err
                });
        }
        self.dispatch_tool(name, args, &access).await
    }

    async fn dispatch_tool(
        &self,
        name: &str,
        args: &Value,
        access: &ResolvedToolAccess,
    ) -> Result<Value, McpToolError> {
        match name {
            "orchestrator_capabilities" => self.capabilities_tool(args).await,
            // Boxed so these large futures do not enlarge every tool call's future.
            "delegate_candidates" => Box::pin(self.delegate_candidates(args)).await,
            "promote_candidate" => Box::pin(self.promote_candidate(args)).await,
            "delegate_task" => Box::pin(self.delegate_task(args)).await,
            "task_status" => self.task_status(args).await,
            "task_cancel" => self.task_cancel(args).await,
            "cgear_task_wake_policy" => self.task_wake_policy(args).await,
            "cgear_task_dispose" => self.task_dispose(args).await,
            "cgear_task_accept" => Box::pin(self.task_accept(args)).await,
            "tool_search" => self.tool_search(args, access),
            "tool_call" => Err(McpToolError::invalid(
                "Cannot invoke `tool_call` via tool_call.",
            )),
            "cgear_topic_get" => self.cgear_topic_get(args, access),
            "cgear_topic_memory_list" => self.cgear_topic_memory_list(args, access),
            "cgear_topic_memory_get" => self.cgear_topic_memory_get(args, access),
            "cgear_topic_memory_upsert" => self.cgear_topic_memory_upsert(args, access).await,
            "cgear_topic_memory_supersede" => self.cgear_topic_memory_supersede(args, access).await,
            "cgear_topic_thread_find" => self.cgear_topic_thread_find(args, access),
            "cgear_topic_thread_read" => self.cgear_topic_thread_read(args, access),
            "cgear_topic_ask" => Box::pin(self.cgear_topic_ask(args, access)).await,
            "cgear_topic_handoff" => Box::pin(self.cgear_topic_handoff(args, access)).await,
            "cgear_task_context_get" => self.cgear_task_context_get(args),
            "cgear_git_status" => self.cgear_git_status(args).await,
            "cgear_git_diff" => self.cgear_git_diff(args).await,
            "cgear_git_log" => self.cgear_git_log(args).await,
            "cgear_file_read" => Box::pin(self.cgear_file_read(args)).await,
            "cgear_file_search" => Box::pin(self.cgear_file_search(args)).await,
            "cgear_thread_list" => self.thread_list(args),
            "cgear_thread_read" => self.thread_read(args).await,
            "cgear_thread_import" => self.thread_import(args).await,
            "cgear_thread_send" => self.thread_send(args).await,
            "cgear_thread_interrupt" => self.thread_interrupt(args).await,
            "cgear_pending_request_list" => self.pending_request_list(args),
            "cgear_pending_request_respond" => self.pending_request_respond(args).await,
            "schedule_task" => self.schedule_task(args).await,
            "list_scheduled_tasks" => self.list_scheduled_tasks(args),
            "delete_scheduled_task" => self.delete_scheduled_task(args),
            "run_scheduled_task_now" => self.run_scheduled_task_now(args).await,
            "cgear_queue" => self.cgear_queue(args).await,
            "cgear_thread_search" => self.cgear_thread_search(args),
            "cgear_thread_update" => self.cgear_thread_update(args).await,
            "cgear_thread_organize" => self.cgear_thread_organize(args).await,
            "cgear_thread_group" => self.cgear_thread_group(args).await,
            "cgear_thread_configure" => self.cgear_thread_configure(args).await,
            "cgear_thread_transfer" => self.cgear_thread_transfer(args).await,
            "cgear_thread_fork" => self.cgear_thread_fork(args).await,
            "cgear_thread_handoff" => self.cgear_thread_handoff(args).await,
            "cgear_environment_links" => self.cgear_environment_links(),
            "cgear_thread_force_stop" => self.cgear_thread_force_stop(args).await,
            "cgear_thread_wait" => self.cgear_thread_wait(args).await,
            "cgear_background_wait" => self.cgear_background_wait(args).await,
            "cgear_project_list" => self.cgear_project_list(args),
            "cgear_project_read" => self.cgear_project_read(args),
            "cgear_project_clone" => self.cgear_project_clone(args).await,
            "cgear_project_create" => self.cgear_project_create(args).await,
            "cgear_project_update" => self.cgear_project_update(args).await,
            "cgear_project_delete" => self.cgear_project_delete(args).await,
            "cgear_worktree_list" => self.cgear_worktree_list(args).await,
            "cgear_worktree_status" => self.cgear_worktree_status(args).await,
            "cgear_worktree_handoff" => self.cgear_worktree_handoff(args).await,
            "create_threads" => self.create_threads(args).await,
            "cgear_thread_launch" => self.cgear_thread_launch(args).await,
            "cgear_submit_output" => self.cgear_submit_output(args).await,
            "pull_request_create" => self.pull_request_create(args).await,
            "pull_request_read" => self.pull_request_read(args).await,
            "pull_request_list" => self.pull_request_list(args).await,
            "pull_request_update" => self.pull_request_update(args).await,
            "pull_request_respond" => self.pull_request_respond(args).await,
            "pull_request_review" => self.pull_request_review(args).await,
            "pull_request_merge" => self.pull_request_merge(args).await,
            "read_pull_request_guide" => self.read_pull_request_guide(args).await,
            "write_pull_request_guides" => self.write_pull_request_guides(args).await,
            "link_pull_request" => self.link_pull_request(args),
            "link_pull_requests" => self.link_pull_requests(args),
            "unlink_pull_request" => self.unlink_pull_request(args),
            "unlink_pull_requests" => self.unlink_pull_requests(args),
            "list_thread_pull_requests" => self.list_thread_pull_requests(args),
            "ci_logs" => self.ci_logs(args).await,
            "ci_rerun" => self.ci_rerun(args).await,
            "watch_pull_request" => self.watch_pull_request(args).await,
            "unwatch_pull_request" => self.unwatch_pull_request(args),
            "request_secret" => self.request_secret(args).await,
            "cgear_mcp_servers_read" => self.cgear_mcp_servers_read(),
            "cgear_mcp_server_update" => self.cgear_mcp_server_update(args).await,
            "link_issue" => self.link_issue(args).await,
            "unlink_issue" => self.unlink_issue(args).await,
            "issue_read" => self.issue_read(args).await,
            "issue_list" => self.issue_list(args).await,
            "issue_create" => Box::pin(self.issue_create(args)).await,
            "issue_update" => Box::pin(self.issue_update(args)).await,
            "issue_comment" => self.issue_comment(args).await,
            "preview_status" => self.preview_status(args).await,
            "preview_open" => self.preview_open(args).await,
            "preview_navigate" => self.preview_navigate(args).await,
            "preview_snapshot" => self.preview_snapshot(args).await,
            "preview_click" => self.preview_click(args).await,
            "preview_type" => self.preview_type(args).await,
            "preview_screenshot" => self.preview_screenshot(args).await,
            "preview_console" => self.preview_console(args).await,
            "cgear_attachment_prepare_upload" => self.cgear_attachment_prepare_upload(args).await,
            "cgear_attachment_discard" => self.cgear_attachment_discard(args).await,
            "cgear_thread_send_attachments" => self.cgear_thread_send_attachments(args).await,
            "html_preview" => self.html_preview(args).await,
            "html_render" => self.html_render(args).await,
            other => Err(McpToolError::new(
                "unknown_tool",
                format!("Unknown tool: {other}"),
            )),
        }
    }

    fn resolve_workspace_root_for_mcp(&self, thread_id: &ThreadId) -> Result<String, McpToolError> {
        let db = self
            .orchestrator
            .db()
            .lock()
            .map_err(|_| McpToolError::internal("database lock poisoned"))?;
        let conn = db.connection();
        let thread = ProjectionStore::get_thread_shell(conn, thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Thread {thread_id} not found.")))?;
        if let Some(root) = thread
            .workspace
            .as_ref()
            .map(|ws| ws.root_path.trim())
            .filter(|root| !root.is_empty() && !self.orchestrator.overlaps_topic_cwd_root(root))
        {
            return Ok(root.to_owned());
        }
        let project = ProjectionStore::resolve_effective_project(conn, &thread)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| {
                McpToolError::invalid("Topic has no bound project. Bind a project first.")
            })?;
        let root = project.workspace_root.trim();
        if root.is_empty() {
            return Err(McpToolError::invalid(format!(
                "Thread {thread_id} has no configured workspace root."
            )));
        }
        Ok(root.to_owned())
    }

    async fn pull_request_create(&self, args: &Value) -> Result<Value, McpToolError> {
        let title = required_str(args, &["title"])?;
        let body = optional_str(args, &["body"])?;
        let base = optional_str(args, &["base", "baseBranch", "base_branch"])?;
        let head = optional_str(args, &["head", "headBranch", "head_branch"])?;
        let draft = optional_bool(args, &["draft"])?.unwrap_or(false);
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_thread_accessible(&thread_id)?;
        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;
        let req = cgear_contracts::PullRequestCreateRequest {
            title,
            body,
            base,
            head,
            draft,
        };
        let root_for_call = root.clone();
        let pr = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge::create_pull_request(root_for_call, &req)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;
        self.pr_watcher.invalidate_workspace(&root);
        // Auto-link newly created PR to the calling thread with source="created".
        let target = cgear_workspace::forge::parse_pull_request_url(&pr.url).ok();
        let (host, repo, number, url) = match target {
            Some(t) => (t.host, t.repository, t.number, t.url),
            None => {
                let detected_host = cgear_workspace::forge::detect_forge_remote(&root)
                    .map(|r| r.host.to_ascii_lowercase())
                    .unwrap_or_else(|| match pr.forge {
                        cgear_contracts::ForgeKind::Github => "github.com".to_owned(),
                        cgear_contracts::ForgeKind::Forgejo => "codeberg.org".to_owned(),
                    });
                (detected_host, pr.repo.clone(), pr.number, pr.url.clone())
            }
        };
        if number > 0 && !url.trim().is_empty() {
            let now = IsoDateTime::now();
            let linked = if let Ok(db) = self.orchestrator.db().lock() {
                ProjectionStore::upsert_thread_pull_request(
                    db.connection(),
                    &thread_id,
                    &host,
                    &repo,
                    number,
                    &url,
                    cgear_contracts::PullRequestLinkSource::Created,
                    &now,
                    Some(&pr),
                )
                .is_ok()
            } else {
                false
            };
            if linked {
                let _ = self.orchestrator.broadcast_thread_updated(&thread_id);
            }
        }
        serde_json::to_value(&pr).map_err(|e| McpToolError::internal(e.to_string()))
    }

    fn resolve_pr_target_for_mcp(
        &self,
        args: &Value,
        root: Option<&str>,
    ) -> Result<cgear_workspace::forge::ParsedPullRequestTarget, McpToolError> {
        let url = optional_str(args, &["url"])?;
        let repository = optional_str(args, &["repository", "repo"])?;
        let number = optional_u64(args, &["number"])?;
        let host = optional_str(args, &["host"])?;
        cgear_workspace::forge::resolve_pull_request_target(
            root.map(std::path::Path::new),
            url.as_deref(),
            repository.as_deref(),
            number,
            host.as_deref(),
        )
        .map_err(|e| McpToolError::invalid(e.to_string()))
    }

    fn link_pull_request(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_thread_accessible(&thread_id)?;
        let root = self.resolve_workspace_root_for_mcp(&thread_id).ok();
        let target = self.resolve_pr_target_for_mcp(args, root.as_deref())?;
        self.ensure_lead_remote_matches_project(
            root.as_deref().unwrap_or(""),
            &target.host,
            &target.repository,
        )?;
        let now = IsoDateTime::now();
        let already_linked = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let (_, already) = ProjectionStore::upsert_thread_pull_request(
                db.connection(),
                &thread_id,
                &target.host,
                &target.repository,
                target.number,
                &target.url,
                cgear_contracts::PullRequestLinkSource::Agent,
                &now,
                None,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?;
            already
        };
        let _ = self.orchestrator.broadcast_thread_updated(&thread_id);
        Ok(json!({
            "host": target.host,
            "repository": target.repository,
            "number": target.number,
            "url": target.url,
            "alreadyLinked": already_linked,
        }))
    }

    fn link_pull_requests(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_thread_accessible(&thread_id)?;
        let urls = optional_str_array(args, &["urls"])?
            .filter(|u| !u.is_empty())
            .ok_or_else(|| McpToolError::invalid("Argument `urls` must be a non-empty array."))?;

        let mut targets: Vec<cgear_workspace::forge::ParsedPullRequestTarget> = Vec::new();
        let mut invalid_urls: Vec<String> = Vec::new();
        for raw in urls {
            match cgear_workspace::forge::parse_pull_request_url(&raw) {
                Ok(parsed) => {
                    if !targets.iter().any(|seen| {
                        seen.host.eq_ignore_ascii_case(&parsed.host)
                            && seen.repository.eq_ignore_ascii_case(&parsed.repository)
                            && seen.number == parsed.number
                    }) {
                        targets.push(parsed);
                    }
                }
                Err(_) => invalid_urls.push(raw),
            }
        }

        let root = self.resolve_workspace_root_for_mcp(&thread_id).ok();
        let now = IsoDateTime::now();
        for target in &targets {
            self.ensure_lead_remote_matches_project(
                root.as_deref().unwrap_or(""),
                &target.host,
                &target.repository,
            )?;
        }
        let mut fresh: Vec<cgear_workspace::forge::ParsedPullRequestTarget> = Vec::new();
        let mut already: Vec<cgear_workspace::forge::ParsedPullRequestTarget> = Vec::new();
        {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            for target in &targets {
                let (_, was_linked) = ProjectionStore::upsert_thread_pull_request(
                    db.connection(),
                    &thread_id,
                    &target.host,
                    &target.repository,
                    target.number,
                    &target.url,
                    cgear_contracts::PullRequestLinkSource::Agent,
                    &now,
                    None,
                )
                .map_err(|e| McpToolError::internal(e.to_string()))?;
                if was_linked {
                    already.push(target.clone());
                } else {
                    fresh.push(target.clone());
                }
            }
        }
        if !targets.is_empty() {
            let _ = self.orchestrator.broadcast_thread_updated(&thread_id);
        }

        let group_by_repo = |items: &[cgear_workspace::forge::ParsedPullRequestTarget]| -> Vec<Value> {
            let mut groups: BTreeMap<(String, String), Vec<u64>> = BTreeMap::new();
            for item in items {
                groups
                    .entry((item.host.clone(), item.repository.clone()))
                    .or_default()
                    .push(item.number);
            }
            groups
                .into_iter()
                .map(|((host, repository), numbers)| {
                    json!({ "host": host, "repository": repository, "numbers": numbers })
                })
                .collect()
        };

        let mut out = json!({
            "linked": group_by_repo(&fresh),
            "alreadyLinked": group_by_repo(&already),
            "linkedCount": targets.len(),
        });
        if !invalid_urls.is_empty() {
            out["invalidUrls"] = json!(invalid_urls);
        }
        Ok(out)
    }

    fn unlink_pull_request(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_thread_accessible(&thread_id)?;
        let root = self.resolve_workspace_root_for_mcp(&thread_id).ok();
        let target = self.resolve_pr_target_for_mcp(args, root.as_deref())?;
        self.ensure_lead_remote_matches_project(
            root.as_deref().unwrap_or(""),
            &target.host,
            &target.repository,
        )?;
        let was_linked = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::unlink_thread_pull_request(
                db.connection(),
                &thread_id,
                &target.host,
                &target.repository,
                target.number,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        if was_linked {
            let _ = self.orchestrator.broadcast_thread_updated(&thread_id);
        }
        Ok(json!({
            "host": target.host,
            "repository": target.repository,
            "number": target.number,
            "wasLinked": was_linked,
        }))
    }

    fn unlink_pull_requests(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_thread_accessible(&thread_id)?;
        let raw_states = optional_str_array(args, &["states"])?
            .filter(|s| !s.is_empty())
            .ok_or_else(|| McpToolError::invalid("Argument `states` must be a non-empty array."))?;
        let root = self.resolve_workspace_root_for_mcp(&thread_id).ok();
        let states = parse_pr_states_filter(&raw_states)?;

        let (unlinked_rows, remaining) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let is_lead = ProjectionStore::get_topic_by_lead_thread_id(
                db.connection(),
                &self.scope.parent_thread_id,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .is_some();
            if is_lead {
                let existing =
                    ProjectionStore::list_thread_pull_requests(db.connection(), &thread_id, None)
                        .map_err(|e| McpToolError::internal(e.to_string()))?;
                let inferred = root
                    .as_deref()
                    .and_then(|r| cgear_workspace::forge::detect_forge_remote(std::path::Path::new(r)));
                for link in existing {
                    let link_state = link.snapshot.as_ref().map(|s| s.state);
                    let matches_state = states.iter().any(|st| {
                        link_state == Some(*st)
                            || (link_state.is_none() && *st == cgear_contracts::PullRequestState::Open)
                    });
                    if !matches_state {
                        continue;
                    }
                    let Some(ref inf) = inferred else {
                        return Err(McpToolError::invalid(
                            "Bound project has no configured Git remote for pull request operations.",
                        ));
                    };
                    let inf_repo = format!("{}/{}", inf.owner, inf.repo);
                    if !inf.host.eq_ignore_ascii_case(&link.host)
                        || !inf_repo.eq_ignore_ascii_case(&link.repository)
                    {
                        return Err(McpToolError::forbidden(format!(
                            "Topic Lead may only access pull requests in the bound project repository ({}/{}), not {}/{}.",
                            inf.host, inf_repo, link.host, link.repository
                        )));
                    }
                }
            }
            let unlinked = ProjectionStore::unlink_thread_pull_requests_by_states(
                db.connection(),
                &thread_id,
                &states,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?;
            let left = ProjectionStore::list_thread_pull_requests(db.connection(), &thread_id, None)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .len();
            (unlinked, left)
        };
        if !unlinked_rows.is_empty() {
            let _ = self.orchestrator.broadcast_thread_updated(&thread_id);
        }

        let mut groups: BTreeMap<(String, String, String), Vec<u64>> = BTreeMap::new();
        for link in &unlinked_rows {
            let state_str = link
                .snapshot
                .as_ref()
                .map(|s| match s.state {
                    cgear_contracts::PullRequestState::Merged => "merged",
                    cgear_contracts::PullRequestState::Closed => "closed",
                    cgear_contracts::PullRequestState::Open
                    | cgear_contracts::PullRequestState::Draft => "open",
                })
                .unwrap_or("open")
                .to_owned();
            groups
                .entry((link.host.clone(), link.repository.clone(), state_str))
                .or_default()
                .push(link.number);
        }
        let unlinked_json: Vec<Value> = groups
            .into_iter()
            .map(|((host, repository, state), numbers)| {
                json!({
                    "host": host,
                    "repository": repository,
                    "state": state,
                    "numbers": numbers,
                })
            })
            .collect();

        Ok(json!({
            "unlinked": unlinked_json,
            "unlinkedCount": unlinked_rows.len(),
            "remaining": remaining,
        }))
    }

    fn list_thread_pull_requests(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_thread_in_project(&thread_id)?;
        let states = match optional_str_array(args, &["states"])? {
            Some(raw) if !raw.is_empty() => Some(parse_pr_states_filter(&raw)?),
            _ => None,
        };
        let rows = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::list_thread_pull_requests(
                db.connection(),
                &thread_id,
                states.as_deref(),
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        let pull_requests: Vec<Value> = rows
            .into_iter()
            .map(|link| {
                let state = link.snapshot.as_ref().map(|s| match s.state {
                    cgear_contracts::PullRequestState::Merged => "merged",
                    cgear_contracts::PullRequestState::Closed => "closed",
                    cgear_contracts::PullRequestState::Draft => "draft",
                    cgear_contracts::PullRequestState::Open => "open",
                });
                let is_draft = link
                    .snapshot
                    .as_ref()
                    .map(|s| s.state == cgear_contracts::PullRequestState::Draft);
                json!({
                    "host": link.host,
                    "repository": link.repository,
                    "number": link.number,
                    "url": link.url,
                    "source": link.source.as_str(),
                    "watching": link.watch.is_some(),
                    "state": state,
                    "title": link.snapshot.as_ref().map(|s| s.title.as_str()),
                    "headBranch": link.snapshot.as_ref().map(|s| s.head_branch.as_str()),
                    "baseBranch": link.snapshot.as_ref().map(|s| s.base_branch.as_str()),
                    "isDraft": is_draft,
                })
            })
            .collect();
        Ok(json!({
            "pullRequests": pull_requests,
            "chains": [],
            "nextCursor": Value::Null,
        }))
    }

    async fn pull_request_read(&self, args: &Value) -> Result<Value, McpToolError> {
        let repo_target = self.resolve_readonly_repo_target(args)?;
        let root = repo_target.root;
        let thread_id = repo_target.thread_id;
        let include = optional_str_array(args, &["include"])?.unwrap_or_default();
        let wants = |name: &str| include.iter().any(|s| s.eq_ignore_ascii_case(name));

        let url = optional_str(args, &["url"])?;
        let repository = optional_str(args, &["repository", "repo"])?;
        let number = optional_u64(args, &["number"])?;
        let host = optional_str(args, &["host"])?;

        let explicit_target = if url.is_some() || repository.is_some() || number.is_some() {
            if url.is_none()
                && repository.is_none()
                && let Some(num) = number
                && let Some(ref tid) = thread_id
            {
                let linked_match = self.orchestrator.db().lock().ok().and_then(|db| {
                    ProjectionStore::list_thread_pull_requests(db.connection(), tid, None)
                        .ok()?
                        .into_iter()
                        .find(|l| l.number == num)
                });
                if let Some(link) = linked_match {
                    Some(cgear_workspace::forge::ParsedPullRequestTarget {
                        host: link.host,
                        repository: link.repository,
                        number: link.number,
                        url: link.url,
                    })
                } else {
                    Some(self.resolve_pr_target_for_mcp(args, Some(&root))?)
                }
            } else {
                Some(self.resolve_pr_target_for_mcp(args, Some(&root))?)
            }
        } else {
            None
        };
        if let Some(ref target) = explicit_target {
            self.ensure_lead_remote_matches_project(&root, &target.host, &target.repository)?;
        }

        let root_for_call = root.clone();
        let target_for_call = explicit_target.clone();
        let (target, watch_read) = tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
            let path = std::path::Path::new(&root_for_call);
            if let Some(t) = target_for_call {
                let read = cgear_workspace::forge::fetch_pull_request_for_watch(path, &t.url)?;
                Ok((t, read))
            } else {
                let snap = cgear_workspace::forge::get_branch_pull_request(path, None);
                if let Some(err) = snap.error {
                    anyhow::bail!("{err}");
                }
                let pr = snap.pull_request.ok_or_else(|| {
                    anyhow::anyhow!(
                        "This thread's branch has no known PR. Pass number/url, or open one with pull_request_create."
                    )
                })?;
                let t = cgear_workspace::forge::parse_pull_request_url(&pr.url).unwrap_or_else(|_| {
                    let h = cgear_workspace::forge::detect_forge_remote(path)
                        .map(|r| r.host.to_ascii_lowercase())
                        .unwrap_or_else(|| "github.com".to_owned());
                    cgear_workspace::forge::ParsedPullRequestTarget {
                        host: h,
                        repository: pr.repo.clone(),
                        number: pr.number,
                        url: pr.url.clone(),
                    }
                });
                let read = cgear_workspace::forge::fetch_pull_request_for_watch(path, &t.url)
                    .unwrap_or(cgear_workspace::forge::PullRequestWatchRead {
                        info: pr,
                        mergeable: cgear_workspace::forge::PullRequestMergeableState::Unknown,
                        merge_commit_sha: None,
                        merged_by: None,
                    });
                Ok((t, read))
            }
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;

        let info = watch_read.info;
        // Update stored snapshot if this PR is already linked to the thread.
        if let Some(ref tid) = thread_id
            && let Ok(db) = self.orchestrator.db().lock()
        {
            let _ = ProjectionStore::update_thread_pull_request_snapshot(
                db.connection(),
                tid,
                &target.host,
                &target.repository,
                target.number,
                &info,
            );
        }

        let failed_names: Vec<&str> = info
            .checks
            .iter()
            .filter(|c| c.status == cgear_contracts::CiCheckStatus::Failing)
            .map(|c| c.name.as_str())
            .collect();
        let mergeability = match watch_read.mergeable {
            cgear_workspace::forge::PullRequestMergeableState::Mergeable => "mergeable",
            cgear_workspace::forge::PullRequestMergeableState::Conflicting => "conflicting",
            cgear_workspace::forge::PullRequestMergeableState::Unknown => "unknown",
        };
        let state_str = match info.state {
            cgear_contracts::PullRequestState::Merged => "merged",
            cgear_contracts::PullRequestState::Closed => "closed",
            cgear_contracts::PullRequestState::Open
            | cgear_contracts::PullRequestState::Draft => "open",
        };

        let mut result = json!({
            "host": target.host,
            "repository": target.repository,
            "number": info.number,
            "url": if info.url.is_empty() { target.url.clone() } else { info.url.clone() },
            "title": info.title,
            "state": state_str,
            "isDraft": info.state == cgear_contracts::PullRequestState::Draft,
            "author": info.author,
            "headBranch": info.head_branch,
            "baseBranch": info.base_branch,
            "headSha": info.head_sha,
            "mergeability": mergeability,
            "checks": {
                "passed": info.checks_passed,
                "pending": info.checks_pending,
                "failed": failed_names,
            },
        });

        if wants("body") {
            result["body"] = json!(info.body.unwrap_or_default());
        }
        if wants("checks") {
            result["checkRuns"] = serde_json::to_value(&info.checks)
                .map_err(|e| McpToolError::internal(e.to_string()))?;
        }
        if wants("threads") || wants("comments") {
            let root_conv = root.clone();
            let pr_url = if info.url.is_empty() {
                target.url.clone()
            } else {
                info.url.clone()
            };
            let head_branch = info.head_branch.clone();
            let pr_num = info.number;
            let want_threads = wants("threads");
            let want_comments = wants("comments");
            let conv = tokio::task::spawn_blocking(move || {
                let path = std::path::Path::new(&root_conv);
                let mut out = json!({ "truncated": false, "nextCursor": Value::Null });
                if want_threads
                    && let Ok(cgear_contracts::PullRequestDiscussionPage::Threads {
                        threads,
                        next_cursor,
                    }) = cgear_workspace::forge::fetch_pull_request_discussions(
                        path,
                        pr_num,
                        &pr_url,
                        &head_branch,
                        None,
                        None,
                        false,
                    )
                {
                    out["reviewThreads"] = serde_json::to_value(&threads).unwrap_or(json!([]));
                    out["nextCursor"] = json!(next_cursor);
                }
                if want_comments {
                    let mut comments = Vec::new();
                    for kind in [
                        cgear_contracts::PullRequestActivityKind::Comments,
                        cgear_contracts::PullRequestActivityKind::Reviews,
                    ] {
                        if let Ok(page) = cgear_workspace::forge::fetch_pull_request_activity(
                            path,
                            pr_num,
                            &pr_url,
                            &head_branch,
                            kind,
                            1,
                            None,
                            false,
                        ) {
                            let kind_str = match kind {
                                cgear_contracts::PullRequestActivityKind::Comments => {
                                    "issue-comment"
                                }
                                cgear_contracts::PullRequestActivityKind::Reviews => "review",
                                _ => "comment",
                            };
                            for e in page.entries {
                                comments.push(json!({
                                    "id": e.id,
                                    "kind": kind_str,
                                    "author": e.author,
                                    "body": e.text,
                                    "createdAt": e.occurred_at,
                                    "reviewState": e.review_state,
                                }));
                            }
                        }
                    }
                    out["comments"] = json!(comments);
                }
                out
            })
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?;
            result["conversation"] = conv;
        }
        if wants("diff") {
            let root_diff = root;
            let forge_kind = info.forge;
            let repo_slug = info.repo.clone();
            let pr_num = info.number;
            let head_sha = info.head_sha.clone();
            let diff = tokio::task::spawn_blocking(move || {
                cgear_workspace::forge::fetch_pull_request_diff(
                    std::path::Path::new(&root_diff),
                    forge_kind,
                    &repo_slug,
                    pr_num,
                    head_sha.as_deref(),
                )
            })
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;
            result["diff"] = serde_json::to_value(&diff)
                .map_err(|e| McpToolError::internal(e.to_string()))?;
        }

        let _ = host;
        Ok(result)
    }

    async fn ci_logs(&self, args: &Value) -> Result<Value, McpToolError> {
        let run_id = optional_str(args, &["runId", "run_id"])?;
        let pr_number = optional_u64(args, &["number"])?;
        let check_name = optional_str(args, &["checkName", "check_name", "check"])?;
        let tail_lines = optional_u64(args, &["tailLines", "tail_lines"])?.map(|n| {
            (n as usize).clamp(
                cgear_workspace::forge::MIN_CI_LOG_TAIL_LINES,
                cgear_workspace::forge::MAX_CI_LOG_TAIL_LINES,
            )
        });
        let max_bytes = optional_u64(args, &["maxBytes", "max_bytes"])?
            .map(|n| n as usize)
            .unwrap_or(cgear_workspace::forge::DEFAULT_MAX_CI_LOG_BYTES);
        let root = self.resolve_readonly_repo_target(args)?.root;
        let effective_tail = tail_lines.or(pr_number.map(|_| cgear_workspace::forge::DEFAULT_CI_LOG_TAIL_LINES));
        let _repo = optional_str(args, &["repository", "repo"])?;
        let result = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge::fetch_ci_logs_with_options(
                root,
                run_id.as_deref(),
                pr_number,
                check_name.as_deref(),
                effective_tail,
                max_bytes,
            )
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;
        serde_json::to_value(&result).map_err(|e| McpToolError::internal(e.to_string()))
    }

    async fn ci_rerun(&self, args: &Value) -> Result<Value, McpToolError> {
        let run_id = optional_str(args, &["runId", "run_id"])?;
        let pr_number = optional_u64(args, &["number"])?;
        let check_name = optional_str(args, &["check", "checkName", "check_name"])?;
        let failed_only = optional_bool(args, &["failedOnly", "failed_only"])?.unwrap_or(true);
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_thread_accessible(&thread_id)?;
        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;
        let repo_arg = optional_str(args, &["repository", "repo"])?;
        if let Some(ref repo) = repo_arg {
            let inferred_host =
                cgear_workspace::forge::detect_forge_remote(std::path::Path::new(&root))
                    .map(|r| r.host)
                    .unwrap_or_else(|| "github.com".to_owned());
            let (host, repository) =
                if let Ok(parsed) = cgear_workspace::forge::parse_pull_request_url(repo) {
                    (parsed.host, parsed.repository)
                } else {
                    (inferred_host, repo.trim().to_owned())
                };
            self.ensure_lead_remote_matches_project(&root, &host, &repository)?;
        } else if let Some(inferred) =
            cgear_workspace::forge::detect_forge_remote(std::path::Path::new(&root))
        {
            let inferred_repo = format!("{}/{}", inferred.owner, inferred.repo);
            self.ensure_lead_remote_matches_project(&root, &inferred.host, &inferred_repo)?;
        } else {
            self.ensure_lead_remote_matches_project(&root, "", "")?;
        }
        let root_for_call = root.clone();
        let result = tokio::task::spawn_blocking(move || {
            cgear_workspace::forge::rerun_ci_with_options(
                root_for_call,
                run_id.as_deref(),
                pr_number,
                check_name.as_deref(),
                failed_only,
            )
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
        .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;
        self.pr_watcher.invalidate_workspace(&root);
        serde_json::to_value(&result).map_err(|e| McpToolError::internal(e.to_string()))
    }

    async fn watch_pull_request(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_thread_accessible(&thread_id)?;
        let root = self.resolve_workspace_root_for_mcp(&thread_id)?;
        let until = match optional_str(args, &["until"])?.as_deref() {
            None => None,
            Some("checks") => Some(cgear_contracts::PullRequestWatchUntil::Checks),
            Some("merged") => Some(cgear_contracts::PullRequestWatchUntil::Merged),
            Some(other) => {
                return Err(McpToolError::invalid(format!(
                    "Invalid `until` value `{other}`. Expected `checks` or `merged`."
                )));
            }
        };

        let url = optional_str(args, &["url"])?;
        let repository = optional_str(args, &["repository", "repo"])?;
        let number = optional_u64(args, &["number"])?;
        let target = if url.is_some() || repository.is_some() || number.is_some() {
            self.resolve_pr_target_for_mcp(args, Some(&root))?
        } else {
            let root_for_call = root.clone();
            tokio::task::spawn_blocking(move || -> anyhow::Result<_> {
                let path = std::path::Path::new(&root_for_call);
                let snap = cgear_workspace::forge::get_branch_pull_request(path, None);
                if let Some(err) = snap.error {
                    anyhow::bail!("{err}");
                }
                let pr = snap.pull_request.ok_or_else(|| {
                    anyhow::anyhow!(
                        "This thread's branch has no known PR. Pass url or number, or open one with pull_request_create."
                    )
                })?;
                Ok(cgear_workspace::forge::parse_pull_request_url(&pr.url).unwrap_or_else(|_| {
                    let h = cgear_workspace::forge::detect_forge_remote(path)
                        .map(|r| r.host.to_ascii_lowercase())
                        .unwrap_or_else(|| "github.com".to_owned());
                    cgear_workspace::forge::ParsedPullRequestTarget {
                        host: h,
                        repository: pr.repo,
                        number: pr.number,
                        url: pr.url,
                    }
                }))
            })
            .await
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .map_err(|e| McpToolError::new("forge_error", e.to_string()))?
        };

        self.ensure_lead_remote_matches_project(&root, &target.host, &target.repository)?;
        let outcome = self
            .pr_watcher
            .watch_pull_request(
                &self.orchestrator,
                &thread_id,
                &root,
                &target.host,
                &target.repository,
                target.number,
                &target.url,
                until,
            )
            .await
            .map_err(|e| McpToolError::new("forge_error", e.to_string()))?;

        let mut out = json!({
            "host": outcome.host,
            "repository": outcome.repository,
            "number": outcome.number,
            "url": outcome.url,
            "watching": outcome.watching,
            "wasWatching": outcome.was_watching,
        });
        if let Some(state) = outcome.state {
            out["state"] = json!(state);
        }
        if let Some(checks_state) = outcome.checks_state {
            out["checksState"] = json!(checks_state);
        }
        if let Some(next) = outcome.next {
            out["next"] = json!(next);
        }
        Ok(out)
    }

    fn unwatch_pull_request(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = optional_str(args, &["threadId", "thread_id"])?
            .map(ThreadId::new)
            .unwrap_or_else(|| self.scope.parent_thread_id.clone());
        self.ensure_thread_accessible(&thread_id)?;
        let root = self.resolve_workspace_root_for_mcp(&thread_id).ok();
        let target = self.resolve_pr_target_for_mcp(args, root.as_deref())?;
        self.ensure_lead_remote_matches_project(
            root.as_deref().unwrap_or(""),
            &target.host,
            &target.repository,
        )?;
        let outcome = self
            .pr_watcher
            .unwatch_pull_request(
                &self.orchestrator,
                &thread_id,
                &target.host,
                &target.repository,
                target.number,
                &target.url,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?;
        Ok(json!({
            "host": outcome.host,
            "repository": outcome.repository,
            "number": outcome.number,
            "url": outcome.url,
            "watching": false,
            "wasWatching": outcome.was_watching,
        }))
    }

    fn tool_search(&self, args: &Value, access: &ResolvedToolAccess) -> Result<Value, McpToolError> {
        let query = optional_str(args, &["query"])?.unwrap_or_default();
        if query.chars().count() > MAX_TOOL_SEARCH_QUERY_CHARS {
            return Err(McpToolError::invalid(format!(
                "Argument `query` exceeds maximum length of {MAX_TOOL_SEARCH_QUERY_CHARS} characters."
            )));
        }
        let trimmed = query.trim();
        let mut tools: Vec<Value> = deferred_tool_definitions()
            .into_iter()
            .filter(|tool| {
                tool.get("name")
                    .and_then(Value::as_str)
                    .and_then(find_tool_spec)
                    .is_some_and(|spec| access.is_available(spec))
            })
            .collect();
        if !trimmed.is_empty() {
            let terms = search_terms(trimmed);
            let mut scored: Vec<(i32, Value)> = tools
                .into_iter()
                .filter_map(|tool| {
                    let spec = tool
                        .get("name")
                        .and_then(Value::as_str)
                        .and_then(find_tool_spec)?;
                    let score = tool_search_score(&tool, spec, &terms);
                    (score > 0).then_some((score, tool))
                })
                .collect();
            scored.sort_by(|a, b| b.0.cmp(&a.0));
            tools = scored.into_iter().map(|(_, tool)| tool).collect();
        }
        tools = apply_tool_search_budget(tools);
        Ok(json!({ "tools": tools }))
    }

    async fn delegate_task(&self, args: &Value) -> Result<Value, McpToolError> {
        // Boxed and resolved out of line: this future already sits near the debug test-thread stack limit.
        let preset_application = self.resolve_preset_application(args)?;
        let args = preset_application.as_ref().map_or(args, |app| &app.args);
        let task = required_str(args, &["task"])?;
        let title = optional_str(args, &["title"])?
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| derive_title(&task));
        let role = optional_str(args, &["role"])?;
        let client_request_id = optional_str(
            args,
            &[
                "clientRequestId",
                "requestId",
                "client_request_id",
                "request_id",
            ],
        )?;

        let target_project_id =
            optional_str(args, &["projectId", "project_id"])?.map(ProjectId::new);
        let target_thread_id =
            optional_str(args, &["targetThreadId", "target_thread_id"])?.map(ThreadId::new);
        let context_policy = match optional_str(args, &["contextPolicy", "context_policy"])?.as_deref() {
            None | Some("normal") => None,
            Some("blind") => Some(cgear_contracts::ThreadContextPolicy::Blind),
            Some(other) => {
                return Err(McpToolError::invalid(format!(
                    "unsupported contextPolicy `{other}` (expected `normal` or `blind`)"
                )));
            }
        };

        let mut acceptance = match args.get("acceptance") {
            None | Some(Value::Null) => None,
            Some(raw) => Some(
                serde_json::from_value::<cgear_contracts::DelegatedAcceptancePolicy>(raw.clone())
                    .map_err(|e| McpToolError::invalid(format!("Invalid acceptance: {e}")))?,
            ),
        };
        let rework_of_task_id =
            optional_str(args, &["reworkOfTaskId", "rework_of_task_id"])?.map(DelegatedTaskId::new);
        if let Some(ref prior_id) = rework_of_task_id {
            if let Some(ref mut policy) = acceptance {
                if policy
                    .rework_of_task_id
                    .as_ref()
                    .is_some_and(|existing| existing != prior_id)
                {
                    return Err(McpToolError::invalid(
                        "reworkOfTaskId conflicts with acceptance.reworkOfTaskId.",
                    ));
                }
                policy.rework_of_task_id = Some(prior_id.clone());
            } else {
                let prior = self
                    .orchestrator
                    .get_delegated_task(prior_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                    .filter(|t| t.parent_thread_id == self.scope.parent_thread_id)
                    .ok_or_else(|| {
                        McpToolError::not_found(format!(
                            "reworkOfTaskId {prior_id} not found for this parent."
                        ))
                    })?;
                let mut inherited = prior
                    .acceptance
                    .map(|a| a.policy)
                    .ok_or_else(|| {
                        McpToolError::invalid(format!(
                            "reworkOfTaskId {prior_id} has no acceptance policy."
                        ))
                    })?;
                inherited.rework_of_task_id = Some(prior_id.clone());
                // Leave max_rework_attempts unset so the chain's cap is inherited unchanged, and
                // clear request quotes so `inherit_request_criteria` preserves the original bound
                // provenance instead of rebinding against the current human turn.
                inherited.max_rework_attempts = None;
                inherited.from_request = Vec::new();
                inherited.waive = None;
                acceptance = Some(inherited);
            }
        }
        let reviews_task_id =
            optional_str(args, &["reviewsTaskId", "reviews_task_id"])?.map(DelegatedTaskId::new);
        let from_snapshot = match args.get("fromSnapshot").or_else(|| args.get("from_snapshot")) {
            None | Some(Value::Null) => None,
            Some(raw) => Some(
                serde_json::from_value::<cgear_contracts::WorkspaceSnapshotRef>(raw.clone())
                    .map_err(|e| McpToolError::invalid(format!("Invalid fromSnapshot: {e}")))?,
            ),
        };
        if from_snapshot.is_some() && !self.is_orchestrator_v2_enabled() {
            return Err(McpToolError::invalid(
                "fromSnapshot requires Orchestrator v2 with LayerFS enabled in Settings",
            ));
        }

        let (parent_run_grant, is_topic_lead) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let run = ProjectionStore::get_run(conn, &self.scope.parent_run_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| {
                    McpToolError::not_found(format!(
                        "Parent run {} not found.",
                        self.scope.parent_run_id
                    ))
                })?;
            let is_lead = ProjectionStore::get_topic_by_lead_thread_id(
                conn,
                &self.scope.parent_thread_id,
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .is_some();
            (run.delegation_grant, is_lead)
        };

        let dispatch_ceiling = if is_topic_lead {
            parent_run_grant
                .as_ref()
                .map(|g| g.runtime_ceiling)
                .ok_or_else(|| {
                    McpToolError::forbidden("Topic Lead run has no active delegation grant.")
                })?
        } else {
            self.scope.effective_runtime_mode
        };

        let requested_mode = match optional_str(args, &["runtimeMode", "runtime_mode"])? {
            Some(raw) => parse_runtime_mode_arg(&raw)?,
            None => dispatch_ceiling,
        };
        let mut effective_mode = narrow_runtime_mode(dispatch_ceiling, requested_mode);
        if let Some(cap) = preset_application.as_ref().and_then(|app| app.cap) {
            effective_mode = narrow_runtime_mode(effective_mode, cap);
        }
        let interaction_mode = match optional_str(args, &["interactionMode", "interaction_mode"])? {
            Some(raw) => parse_interaction_mode_arg(&raw)?,
            None => InteractionMode::Default,
        };
        let isolation = match optional_str(args, &["isolation"])? {
            Some(raw) => Some(parse_isolation_arg(&raw)?),
            None => None,
        };
        let wake_policy = match optional_str(args, &["wakePolicy", "wake_policy"])? {
            None => cgear_contracts::DelegatedWakePolicy::OnComplete,
            Some(raw) => match raw.trim().to_ascii_lowercase().as_str() {
                "on_complete" | "oncomplete" | "always" => {
                    cgear_contracts::DelegatedWakePolicy::OnComplete
                }
                "settled_only" | "settledonly" => {
                    cgear_contracts::DelegatedWakePolicy::SettledOnly
                }
                "silent" | "none" => cgear_contracts::DelegatedWakePolicy::Silent,
                other => {
                    return Err(McpToolError::invalid(format!(
                        "Invalid wakePolicy `{other}`; expected `on_complete`, `settled_only`, or `silent`."
                    )));
                }
            },
        };
        let remote_target = optional_str(
            args,
            &["environmentId", "environment_id", "linkId", "link_id"],
        )?;

        let _parent_thread = self
            .orchestrator
            .get_thread_shell(&self.scope.parent_thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| {
                McpToolError::not_found(format!(
                    "Parent thread {} not found.",
                    self.scope.parent_thread_id
                ))
            })?;

        if let Some(target_env_or_link) = remote_target {
            if from_snapshot.is_some() {
                return Err(McpToolError::invalid(
                    "Cross-machine Peer delegation does not support `fromSnapshot`; delegate locally.",
                ));
            }
            if context_policy == Some(cgear_contracts::ThreadContextPolicy::Blind) {
                return Err(McpToolError::invalid(
                    "Cross-machine Peer delegation does not yet support `contextPolicy: \"blind\"`; run blind reviewers locally.",
                ));
            }
            if target_thread_id.is_some() {
                return Err(McpToolError::invalid(
                    "Cross-machine Peer delegation does not support reusing `targetThreadId`.",
                ));
            }
            if acceptance.is_some() || reviews_task_id.is_some() || rework_of_task_id.is_some() {
                return Err(McpToolError::invalid(
                    "Cross-machine Peer delegation does not support `acceptance`, `reworkOfTaskId`, or `reviewsTaskId`; delegate locally.",
                ));
            }
            let mut remote_effective_mode = effective_mode;
            let mut source_topic_id: Option<cgear_contracts::TopicId> = None;
            if is_topic_lead {
                let db = self
                    .orchestrator
                    .db()
                    .lock()
                    .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                let conn = db.connection();
                if let Some(ref grant) = parent_run_grant
                    && let Some(ref sid) = grant.granted_by_session_id
                {
                    let now_iso = IsoDateTime::now();
                    let row: Option<(Option<String>, String)> = conn
                        .query_row(
                            "SELECT revoked_at, expires_at FROM auth_sessions WHERE session_id = ?1",
                            [sid.as_str()],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .ok();
                    let valid = match row {
                        Some((None, exp)) => chrono::DateTime::parse_from_rfc3339(&exp)
                            .ok()
                            .zip(chrono::DateTime::parse_from_rfc3339(now_iso.as_str()).ok())
                            .is_some_and(|(e, n)| e > n),
                        _ => false,
                    };
                    if !valid {
                        return Err(McpToolError::forbidden(
                            "Topic Lead delegation grant session is revoked or expired.",
                        ));
                    }
                }
                if let Some(topic) = ProjectionStore::get_topic_by_lead_thread_id(
                    conn,
                    &self.scope.parent_thread_id,
                )
                .map_err(|e| McpToolError::internal(e.to_string()))?
                {
                    if topic.status != cgear_contracts::TopicStatus::Active {
                        return Err(McpToolError::forbidden(format!(
                            "Topic {} is archived and cannot delegate remote tasks.",
                            topic.id
                        )));
                    }
                    if topic.automation_paused {
                        return Err(McpToolError::forbidden(format!(
                            "Topic {} automation is paused; resume before delegating remote tasks.",
                            topic.id
                        )));
                    }
                    remote_effective_mode =
                        narrow_runtime_mode(remote_effective_mode, topic.worker_runtime_ceiling);
                    source_topic_id = Some(topic.id);
                }
            }
            let remote_project_id = target_project_id.map(|p| p.to_string());
            let requested_model = optional_str(args, &["model"])?;
            let thinking = optional_str(args, &["thinking"])?;
            return self
                .delegate_task_remote(
                    &target_env_or_link,
                    remote_project_id,
                    title,
                    task,
                    requested_model,
                    thinking,
                    remote_effective_mode,
                    interaction_mode,
                    isolation,
                    client_request_id,
                    source_topic_id,
                )
                .await;
        }

        if let Some(ref snap) = from_snapshot {
            if target_thread_id.is_some() {
                return Err(McpToolError::invalid(
                    "fromSnapshot requires a fresh Worker thread and cannot reuse `targetThreadId`.",
                ));
            }
            if isolation == Some(WorkspaceMode::Shared) {
                return Err(McpToolError::invalid(
                    "fromSnapshot requires isolated LayerFS workspace mode (cannot use isolation: 'shared').",
                ));
            }
            if snap.thread_id.as_str().trim().is_empty() {
                return Err(McpToolError::invalid(
                    "fromSnapshot.threadId must be a non-empty string.",
                ));
            }
        }

        // Local delegation: check idempotency before dispatching so worktrees aren't duplicated.
        if from_snapshot.is_none()
            && let Some(ref req_id) = client_request_id
        {
            let existing = {
                let db = self
                    .orchestrator
                    .db()
                    .lock()
                    .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                let conn = db.connection();
                match ProjectionStore::find_delegated_task_by_client_request(
                    conn,
                    &self.scope.parent_run_id,
                    req_id,
                )
                .map_err(|e| McpToolError::internal(e.to_string()))?
                {
                    Some(task_record) => {
                        let existing_policy =
                            ProjectionStore::get_thread_shell(conn, &task_record.child_thread_id)
                                .map_err(|e| McpToolError::internal(e.to_string()))?
                                .map(|t| t.context_policy)
                                .unwrap_or(cgear_contracts::ThreadContextPolicy::Normal);
                        Some((task_record, existing_policy))
                    }
                    None => None,
                }
            };
            if let Some((task_record, existing_policy)) = existing {
                let requested_policy =
                    context_policy.unwrap_or(cgear_contracts::ThreadContextPolicy::Normal);
                if existing_policy != requested_policy {
                    return Err(McpToolError::invalid(format!(
                        "clientRequestId `{req_id}` already exists with contextPolicy `{existing_policy:?}`, conflicting with requested `{requested_policy:?}`"
                    )));
                }
                return serde_json::to_value(&task_record)
                    .map_err(|e| McpToolError::internal(e.to_string()));
            }
        }

        let model_selection = self
            .resolve_model_selection(args)
            .await
            .map_err(|err| preset_model_error(preset_application.as_deref(), err))?;
        let task_id = DelegatedTaskId::generate();
        let child_thread_id = target_thread_id.clone().unwrap_or_else(ThreadId::generate);
        let child_run_id = RunId::generate();
        let client_request_id_lookup = client_request_id.clone();
        let cmd = OrchestrationCommand::DelegatedTaskCreate {
            command_id: CommandId::generate(),
            task_id: task_id.clone(),
            parent_thread_id: self.scope.parent_thread_id.clone(),
            parent_run_id: self.scope.parent_run_id.clone(),
            child_thread_id,
            child_run_id,
            title,
            task,
            role,
            model_selection,
            runtime_mode: effective_mode,
            interaction_mode,
            client_request_id,
            isolation,
            workspace_backend: None,
            wake_policy,
            target_project_id,
            target_thread_id,
            context_policy,
            preset: preset_application.map(|app| app.snapshot),
            acceptance: acceptance.map(Box::new),
            reviews_task_id,
            from_snapshot,
        };
        let receipt = self
            .orchestrator
            .dispatch_with_ceiling(cmd, dispatch_ceiling)
            .await
            .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "orchestration_error",
                receipt
                    .error
                    .unwrap_or_else(|| "delegated task was rejected".to_owned()),
            ));
        }
        let task_record = match self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
        {
            Some(record) => record,
            None => {
                let Some(ref req_id) = client_request_id_lookup else {
                    return Err(McpToolError::internal(format!(
                        "Delegated task {task_id} was not persisted."
                    )));
                };
                let db = self
                    .orchestrator
                    .db()
                    .lock()
                    .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                ProjectionStore::find_delegated_task_by_client_request(
                    db.connection(),
                    &self.scope.parent_run_id,
                    req_id,
                )
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| {
                    McpToolError::internal(format!(
                        "Delegated task for clientRequestId `{req_id}` was not persisted."
                    ))
                })?
            }
        };
        task_json_with(
            &task_record,
            json!({
                "next": "Completion wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left."
            }),
        )
    }

    #[allow(clippy::too_many_arguments)]
    async fn delegate_task_remote(
        &self,
        target_env_or_link: &str,
        target_project_id: Option<String>,
        title: String,
        task: String,
        requested_model: Option<String>,
        thinking: Option<String>,
        requested_mode: RuntimeMode,
        interaction_mode: InteractionMode,
        isolation: Option<WorkspaceMode>,
        client_request_id: Option<String>,
        source_topic_id: Option<cgear_contracts::TopicId>,
    ) -> Result<Value, McpToolError> {
        let (peer_link, peer_token) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            find_active_peer_by_id_or_env(&db, target_env_or_link)
                .map_err(|err| McpToolError::new("peer_unavailable", err.to_string()))?
        };

        // Serialize concurrent remote delegations sharing the same (parent_run_id, client_request_id)
        // so duplicates never race and failed `RunSendMessage` attempts can cleanly resume.
        static REMOTE_CLAIM_LOCKS: std::sync::OnceLock<
            std::sync::Mutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
        > = std::sync::OnceLock::new();
        let _inflight_guard = if let Some(ref req_id) = client_request_id {
            let key = format!("{}:{}", self.scope.parent_run_id.as_str(), req_id);
            let lock = {
                let mut map = REMOTE_CLAIM_LOCKS
                    .get_or_init(|| std::sync::Mutex::new(HashMap::new()))
                    .lock()
                    .map_err(|_| McpToolError::internal("remote claim lock map poisoned"))?;
                std::sync::Arc::clone(
                    map.entry(key)
                        .or_insert_with(|| std::sync::Arc::new(tokio::sync::Mutex::new(()))),
                )
            };
            Some(lock.lock_owned().await)
        } else {
            None
        };

        // Atomically claim the idempotency slot BEFORE issuing any remote HTTP requests.
        // If an earlier attempt is still `Queued` (e.g. RunSendMessage hit HTTP 503), reuse its
        // deterministic task/thread/run IDs and retry idempotently.
        let mut remote_thread_id = ThreadId::generate();
        let mut remote_run_id = RunId::generate();
        let mut task_id = DelegatedTaskId::generate();
        let claim_now = IsoDateTime::now();
        let placeholder = RemoteDelegationRecord {
            task_id: task_id.clone(),
            parent_thread_id: self.scope.parent_thread_id.clone(),
            parent_run_id: self.scope.parent_run_id.clone(),
            target_environment_id: peer_link.peer_environment_id.clone(),
            remote_thread_id: Some(remote_thread_id.clone()),
            remote_run_id: Some(remote_run_id.clone()),
            client_request_id: client_request_id.clone(),
            status: RunStatus::Queued,
            summary: None,
            created_at: claim_now.clone(),
            updated_at: claim_now,
        };
        let (claimed, is_new) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            PeerStore::claim_remote_delegation(db.connection(), &placeholder)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        if !is_new {
            if claimed.status != RunStatus::Queued {
                return Ok(remote_delegation_json(&claimed));
            }
            // Resume incomplete dispatch with the exact same deterministic IDs.
            task_id = claimed.task_id;
            if let Some(rtid) = claimed.remote_thread_id {
                remote_thread_id = rtid;
            }
            if let Some(rrid) = claimed.remote_run_id {
                remote_run_id = rrid;
            }
        }

        let release_claim = |orch: &Orchestrator, tid: &DelegatedTaskId| {
            if is_new && let Ok(db) = orch.db().lock() {
                let _ = PeerStore::delete_remote_delegation(db.connection(), tid);
            }
        };

        let effective_mode = narrow_runtime_mode(requested_mode, peer_link.max_runtime_mode);
        let source_env = self
            .orchestrator
            .get_or_init_environment_meta()
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .environment_id;

        let projects =
            match peer_get_projects(&self.http_client, &peer_link.peer_base_url, &peer_token).await
            {
                Ok(projects) => {
                    let _ = record_peer_health(self.orchestrator.db(), &peer_link.id, true, None);
                    projects
                }
                Err(err) => {
                    release_claim(&self.orchestrator, &task_id);
                    record_peer_call_error(self.orchestrator.db(), &peer_link.id, &err);
                    return Err(McpToolError::new("peer_unreachable", err.to_string()));
                }
            };
        let project = match target_project_id {
            Some(ref requested_pid) => match projects
                .iter()
                .find(|p| p.id.as_str() == requested_pid.as_str())
            {
                Some(p) => p,
                None => {
                    release_claim(&self.orchestrator, &task_id);
                    return Err(McpToolError::not_found(format!(
                        "Project `{requested_pid}` not found on peer {}.",
                        peer_link.peer_name
                    )));
                }
            },
            None => match projects.first() {
                Some(p) => p,
                None => {
                    release_claim(&self.orchestrator, &task_id);
                    return Err(McpToolError::new(
                        "peer_project_missing",
                        format!("Peer {} has no registered projects.", peer_link.peer_name),
                    ));
                }
            },
        };

        let mut model_selection = project.default_model_selection.clone().unwrap_or_else(|| {
            ModelSelection {
                instance_id: cgear_contracts::ProviderInstanceId::new("pi"),
                model: "inherit".to_owned(),
                options: Vec::new(),
            }
        });
        if let Some(model) = requested_model {
            model_selection.model = model;
        }
        if let Some(level) = thinking {
            model_selection.options.push(ProviderOptionSelection {
                id: "thinking".to_owned(),
                value: ProviderOptionValue::String(level),
            });
        }

        let link_origin = LinkOrigin {
            source_environment_id: source_env.clone(),
            link_id: peer_link.id.clone(),
            fenced: effective_mode != RuntimeMode::FullAccess,
            source_topic_id,
        };
        let forward_headers = PeerForwardHeaders {
            mode_limit: effective_mode,
            source_env: source_env.to_string(),
            peer_link_id: peer_link.id.to_string(),
        };

        let create_cmd = OrchestrationCommand::ThreadCreate {
            command_id: CommandId::new(format!("cmd_peer_create_{}", task_id.as_str())),
            thread_id: remote_thread_id.clone(),
            project_id: Some(project.id.clone()),
            title,
            model_selection,
            runtime_mode: effective_mode,
            interaction_mode,
            created_by: Actor::Agent,
            creation_source: CreationSource::Mcp,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: isolation,
            workspace_backend: None,
            link_origin: Some(link_origin),
            output_schema: None,
        };
        let create_receipt = match peer_dispatch_command(
            &self.http_client,
            &peer_link.peer_base_url,
            &peer_token,
            &create_cmd,
            Some(&forward_headers),
        )
        .await
        {
            Ok(receipt) => {
                let _ = record_peer_health(self.orchestrator.db(), &peer_link.id, true, None);
                receipt
            }
            Err(err) => {
                release_claim(&self.orchestrator, &task_id);
                record_peer_call_error(self.orchestrator.db(), &peer_link.id, &err);
                return Err(McpToolError::new("peer_dispatch_failed", err.to_string()));
            }
        };
        if create_receipt.status == CommandReceiptStatus::Rejected {
            release_claim(&self.orchestrator, &task_id);
            return Err(McpToolError::new(
                "orchestration_error",
                create_receipt
                    .error
                    .unwrap_or_else(|| "remote threadCreate rejected".to_owned()),
            ));
        }

        let send_cmd = OrchestrationCommand::RunSendMessage {
            command_id: CommandId::new(format!("cmd_peer_send_{}", task_id.as_str())),
            thread_id: remote_thread_id.clone(),
            run_id: remote_run_id.clone(),
            text: task,
            created_by: Actor::Agent,
            creation_source: CreationSource::Mcp,
            sender_thread_id: None,
            model_selection: None,
            queue_if_running: false,
            fresh_context: false,
            restart_active: false,
            attachments: Vec::new(),
            output_schema: None,
        };
        let send_receipt = match peer_dispatch_command(
            &self.http_client,
            &peer_link.peer_base_url,
            &peer_token,
            &send_cmd,
            Some(&forward_headers),
        )
        .await
        {
            Ok(receipt) => {
                let _ = record_peer_health(self.orchestrator.db(), &peer_link.id, true, None);
                receipt
            }
            Err(err) => {
                record_peer_call_error(self.orchestrator.db(), &peer_link.id, &err);
                return Err(McpToolError::new("peer_dispatch_failed", err.to_string()));
            }
        };
        if send_receipt.status == CommandReceiptStatus::Rejected {
            release_claim(&self.orchestrator, &task_id);
            return Err(McpToolError::new(
                "orchestration_error",
                send_receipt
                    .error
                    .unwrap_or_else(|| "remote runSendMessage rejected".to_owned()),
            ));
        }

        let now = IsoDateTime::now();
        let record = RemoteDelegationRecord {
            task_id: task_id.clone(),
            parent_thread_id: self.scope.parent_thread_id.clone(),
            parent_run_id: self.scope.parent_run_id.clone(),
            target_environment_id: peer_link.peer_environment_id.clone(),
            remote_thread_id: Some(remote_thread_id.clone()),
            remote_run_id: Some(remote_run_id),
            client_request_id,
            status: RunStatus::Running,
            summary: None,
            created_at: now.clone(),
            updated_at: now,
        };
        let persisted = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            PeerStore::upsert_remote_delegation(db.connection(), &record)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        self.peer_attention.track(
            self.orchestrator.clone(),
            self.http_client.clone(),
            peer_link,
            peer_token,
            persisted.clone(),
        );
        Ok(remote_delegation_json(&persisted))
    }

    async fn task_status(&self, args: &Value) -> Result<Value, McpToolError> {
        let task_id = DelegatedTaskId::new(required_str(args, &["taskId", "task_id"])?);
        if let Some(mut task) = self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
        {
            if task.parent_thread_id != self.scope.parent_thread_id {
                return Err(McpToolError::forbidden(
                    "Delegated task belongs to a different parent thread.",
                ));
            }
            if task.status.is_terminal() && task.notification_disposed_at.is_none() {
                if let Some(updated) = self
                    .orchestrator
                    .mark_delegated_task_delivered_by(&task_id, Some(&self.scope.parent_run_id))
                    .await
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                {
                    task = updated;
                }
            }
            let (context, workspace_snapshot) = {
                let db = self
                    .orchestrator
                    .db()
                    .lock()
                    .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                let conn = db.connection();
                let ctx = ProjectionStore::get_delegation_context(conn, &task_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                let snap = ProjectionStore::resolve_task_workspace_snapshot(conn, &task)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                (ctx, snap)
            };
            let mut value =
                serde_json::to_value(&task).map_err(|e| McpToolError::internal(e.to_string()))?;
            if let Some(context) = context {
                value["delegationContext"] = topic_tools::delegation_context_index(&context);
            }
            if let Some(snapshot) = workspace_snapshot {
                value["workspaceSnapshot"] = serde_json::to_value(&snapshot)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
            }
            return Ok(value);
        }

        // Check remote delegations table.
        let remote = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            PeerStore::get_remote_delegation(db.connection(), &task_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        }
        .ok_or_else(|| McpToolError::not_found(format!("Delegated task {task_id} not found.")))?;
        if remote.parent_thread_id != self.scope.parent_thread_id {
            return Err(McpToolError::forbidden(
                "Delegated task belongs to a different parent thread.",
            ));
        }

        let Some(ref remote_thread_id) = remote.remote_thread_id else {
            return Ok(remote_delegation_json(&remote));
        };
        let (peer_link, peer_token) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            find_active_peer_by_id_or_env(&db, remote.target_environment_id.as_str())
                .map_err(|err| McpToolError::new("peer_unavailable", err.to_string()))?
        };
        let detail = match peer_get_thread_detail(
            &self.http_client,
            &peer_link.peer_base_url,
            &peer_token,
            remote_thread_id,
        )
        .await
        {
            Ok(detail) => {
                let _ = record_peer_health(self.orchestrator.db(), &peer_link.id, true, None);
                detail
            }
            Err(err) => {
                record_peer_call_error(self.orchestrator.db(), &peer_link.id, &err);
                return Err(McpToolError::new("peer_unreachable", err.to_string()));
            }
        };

        let status = remote
            .remote_run_id
            .as_ref()
            .and_then(|rid| detail.runs.iter().find(|r| &r.id == rid).map(|r| r.status))
            .or_else(|| detail.runs.last().map(|r| r.status))
            .unwrap_or(remote.status);
        let summary = detail.items.iter().rev().find_map(|item| match item {
            TurnItem::AssistantMessage { text, .. } if !text.trim().is_empty() => {
                Some(text.clone())
            }
            _ => None,
        });

        sync_remote_attention_to_local(
            &self.orchestrator,
            &task_id,
            &remote.parent_thread_id,
            &peer_link.peer_environment_id,
            &detail,
        );
        let updated = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            PeerStore::update_remote_delegation_status(
                db.connection(),
                &task_id,
                status,
                summary.as_deref(),
                &IsoDateTime::now(),
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .unwrap_or(remote)
        };
        Ok(remote_delegation_json(&updated))
    }

    async fn task_wake_policy(&self, args: &Value) -> Result<Value, McpToolError> {
        let task_id = DelegatedTaskId::new(required_str(args, &["taskId", "task_id"])?);
        let raw_policy = required_str(args, &["wakePolicy", "wake_policy"])?;
        let wake_policy = match raw_policy.trim().to_ascii_lowercase().as_str() {
            "on_complete" | "oncomplete" | "always" => {
                cgear_contracts::DelegatedWakePolicy::OnComplete
            }
            "settled_only" | "settledonly" => cgear_contracts::DelegatedWakePolicy::SettledOnly,
            "silent" | "none" => cgear_contracts::DelegatedWakePolicy::Silent,
            other => {
                return Err(McpToolError::invalid(format!(
                    "Invalid wakePolicy `{other}`; expected `on_complete`, `settled_only`, or `silent`."
                )));
            }
        };
        let task = self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Delegated task {task_id} not found.")))?;
        if task.parent_thread_id != self.scope.parent_thread_id {
            return Err(McpToolError::forbidden(
                "Delegated task belongs to a different parent thread.",
            ));
        }
        let receipt = self
            .orchestrator
            .update_delegated_task_wake_policy(
                task.parent_thread_id.clone(),
                task_id.clone(),
                wake_policy,
            )
            .await
            .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "orchestration_error",
                receipt
                    .error
                    .unwrap_or_else(|| "wake policy update was rejected".to_owned()),
            ));
        }
        let updated = self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .unwrap_or(task);
        task_json_with(
            &updated,
            json!({
                "commandId": receipt.command_id,
                "receiptStatus": receipt.status,
            }),
        )
    }

    async fn task_dispose(&self, args: &Value) -> Result<Value, McpToolError> {
        let task_id = DelegatedTaskId::new(required_str(args, &["taskId", "task_id"])?);
        let task = self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Delegated task {task_id} not found.")))?;
        if task.parent_thread_id != self.scope.parent_thread_id {
            return Err(McpToolError::forbidden(
                "Delegated task belongs to a different parent thread.",
            ));
        }
        let receipt = self
            .orchestrator
            .dispose_delegated_task_notification(task.parent_thread_id.clone(), task_id.clone())
            .await
            .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "orchestration_error",
                receipt
                    .error
                    .unwrap_or_else(|| "notification dispose was rejected".to_owned()),
            ));
        }
        let updated = self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .unwrap_or(task);
        task_json_with(
            &updated,
            json!({
                "disposed": true,
                "commandId": receipt.command_id,
                "receiptStatus": receipt.status,
            }),
        )
    }

    async fn task_accept(&self, args: &Value) -> Result<Value, McpToolError> {
        let task_id = DelegatedTaskId::new(required_str(args, &["taskId", "task_id"])?);
        let child_run_id = RunId::new(required_str(args, &["childRunId", "child_run_id"])?);
        let revision = optional_str(args, &["revision"])?;
        let state = match required_str(args, &["decision"])?.as_str() {
            "accepted" => DelegatedAcceptanceState::Accepted,
            "changes_requested" => DelegatedAcceptanceState::ChangesRequested,
            "blocked" => DelegatedAcceptanceState::Blocked,
            other => {
                return Err(McpToolError::invalid(format!(
                    "Invalid decision `{other}`; expected `accepted`, `changes_requested`, or `blocked`."
                )));
            }
        };
        let note = optional_str(args, &["note"])?;
        let task = self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Delegated task {task_id} not found.")))?;
        if task.parent_thread_id != self.scope.parent_thread_id {
            return Err(McpToolError::forbidden(
                "Delegated task belongs to a different parent thread.",
            ));
        }
        let receipt = self
            .orchestrator
            .dispatch_with_ceiling(
                OrchestrationCommand::DelegatedTaskRecordAcceptance {
                    command_id: CommandId::generate(),
                    task_id: task_id.clone(),
                    child_run_id,
                    revision,
                    state,
                    actor: DelegatedAcceptor::Lead,
                    actor_thread_id: Some(self.scope.parent_thread_id.clone()),
                    note,
                },
                self.scope.effective_runtime_mode,
            )
            .await
            .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::invalid(
                receipt.error.unwrap_or_else(|| "acceptance decision rejected".to_owned()),
            ));
        }
        let updated = self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .unwrap_or(task);
        serde_json::to_value(&updated).map_err(|e| McpToolError::internal(e.to_string()))
    }

    async fn task_cancel(&self, args: &Value) -> Result<Value, McpToolError> {
        let task_id = DelegatedTaskId::new(required_str(args, &["taskId", "task_id"])?);
        let reason = optional_str(args, &["reason"])?;
        if let Some(task) = self
            .orchestrator
            .get_delegated_task(&task_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
        {
            if task.parent_thread_id != self.scope.parent_thread_id {
                return Err(McpToolError::forbidden(
                    "Delegated task belongs to a different parent thread.",
                ));
            }
            if task.status.is_terminal() {
                return task_json_with(&task, json!({ "cancelled": false }));
            }
            let parent_thread_id = task.parent_thread_id.clone();
            let receipt = self
                .orchestrator
                .cancel_delegated_task(parent_thread_id, task_id.clone(), reason)
                .await
                .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
            if receipt.status == CommandReceiptStatus::Rejected {
                return Err(McpToolError::new(
                    "orchestration_error",
                    receipt
                        .error
                        .unwrap_or_else(|| "task cancel was rejected".to_owned()),
                ));
            }
            let updated = self
                .orchestrator
                .get_delegated_task(&task_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .unwrap_or(task);
            return task_json_with(
                &updated,
                json!({
                    "cancelled": true,
                    "commandId": receipt.command_id,
                    "receiptStatus": receipt.status,
                }),
            );
        }

        // Check remote delegations table.
        let remote = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            PeerStore::get_remote_delegation(db.connection(), &task_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        }
        .ok_or_else(|| McpToolError::not_found(format!("Delegated task {task_id} not found.")))?;
        if remote.parent_thread_id != self.scope.parent_thread_id {
            return Err(McpToolError::forbidden(
                "Delegated task belongs to a different parent thread.",
            ));
        }
        if remote.status.is_terminal() {
            let mut val = remote_delegation_json(&remote);
            if let Value::Object(ref mut map) = val {
                map.insert("cancelled".to_owned(), json!(false));
            }
            return Ok(val);
        }

        let Some(ref remote_thread_id) = remote.remote_thread_id else {
            let mut val = remote_delegation_json(&remote);
            if let Value::Object(ref mut map) = val {
                map.insert("cancelled".to_owned(), json!(false));
            }
            return Ok(val);
        };
        let (peer_link, peer_token) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            find_active_peer_by_id_or_env(&db, remote.target_environment_id.as_str())
                .map_err(|err| McpToolError::new("peer_unavailable", err.to_string()))?
        };
        let source_env = self
            .orchestrator
            .get_or_init_environment_meta()
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .environment_id;
        let forward_headers = PeerForwardHeaders {
            mode_limit: narrow_runtime_mode(
                self.scope.effective_runtime_mode,
                peer_link.max_runtime_mode,
            ),
            source_env: source_env.to_string(),
            peer_link_id: peer_link.id.to_string(),
        };
        let interrupt_cmd = OrchestrationCommand::RunInterrupt {
            command_id: CommandId::generate(),
            thread_id: remote_thread_id.clone(),
            run_id: remote.remote_run_id.clone(),
            reason,
            hold_queue: None,
        };
        let receipt = match peer_dispatch_command(
            &self.http_client,
            &peer_link.peer_base_url,
            &peer_token,
            &interrupt_cmd,
            Some(&forward_headers),
        )
        .await
        {
            Ok(receipt) => {
                let _ = record_peer_health(self.orchestrator.db(), &peer_link.id, true, None);
                receipt
            }
            Err(err) => {
                record_peer_call_error(self.orchestrator.db(), &peer_link.id, &err);
                return Err(McpToolError::new("peer_dispatch_failed", err.to_string()));
            }
        };
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "orchestration_error",
                receipt
                    .error
                    .unwrap_or_else(|| "remote task cancel was rejected".to_owned()),
            ));
        }

        let updated = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            PeerStore::update_remote_delegation_status(
                db.connection(),
                &task_id,
                RunStatus::Interrupted,
                None,
                &IsoDateTime::now(),
            )
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .unwrap_or(remote)
        };
        let mut val = remote_delegation_json(&updated);
        if let Value::Object(ref mut map) = val {
            map.insert("cancelled".to_owned(), json!(true));
            map.insert("commandId".to_owned(), json!(receipt.command_id));
            map.insert("receiptStatus".to_owned(), json!(receipt.status));
        }
        Ok(val)
    }

    fn parent_thread(&self) -> Result<ThreadShell, McpToolError> {
        self.orchestrator
            .get_thread_shell(&self.scope.parent_thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| {
                McpToolError::not_found(format!(
                    "Parent thread {} not found.",
                    self.scope.parent_thread_id
                ))
            })
    }

    fn thread_list(&self, args: &Value) -> Result<Value, McpToolError> {
        let include_archived = arg_value(args, &["includeArchived", "include_archived"])
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let requested_project = optional_str(args, &["projectId", "project_id"])?;
        let limit = optional_u64(args, &["limit"])?;
        let parent = self.parent_thread()?;
        let (project_id, threads): (String, Vec<ThreadShell>) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let caller_topic =
                ProjectionStore::get_topic_by_lead_thread_id(conn, &self.scope.parent_thread_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
            let project_id = match requested_project {
                Some(other) if Some(other.as_str()) != parent.project_id.as_ref().map(ProjectId::as_str) => {
                    if let Some(ref topic) = caller_topic {
                        if !topic
                            .projects
                            .iter()
                            .any(|b| b.project_id.as_str() == other.as_str())
                        {
                            return Err(McpToolError::forbidden(
                                "Project is not bound to this Topic.",
                            ));
                        }
                        other
                    } else {
                        return Err(McpToolError::forbidden(
                            "Thread list is restricted to the current project.",
                        ));
                    }
                }
                Some(other) => other,
                None => {
                    if let Some(pid) = ProjectionStore::resolve_effective_project_id(conn, &parent)
                        .map_err(|e| McpToolError::internal(e.to_string()))?
                    {
                        pid.to_string()
                    } else if caller_topic.is_some() {
                        return Err(McpToolError::invalid(
                            "Topic has no bound project. Bind a project first.",
                        ));
                    } else {
                        let threads = if include_archived || parent.archived_at.is_none() {
                            vec![parent]
                        } else {
                            Vec::new()
                        };
                        return Ok(json!({
                            "projectId": Value::Null,
                            "threads": threads,
                        }));
                    }
                }
            };
            let mut out = Vec::new();
            for thread in ProjectionStore::list_threads(conn, include_archived)
                .map_err(|e| McpToolError::internal(e.to_string()))?
            {
                if thread.project_id.as_ref().map(ProjectId::as_str) != Some(project_id.as_str()) {
                    continue;
                }
                if self.is_thread_visible_to_caller(conn, &parent, &thread)? {
                    out.push(thread);
                }
            }
            (project_id, out)
        };
        let threads: Vec<ThreadShell> = match limit {
            Some(n) => threads.into_iter().take(n as usize).collect(),
            None => threads,
        };
        Ok(json!({
            "projectId": project_id,
            "threads": threads,
        }))
    }

    async fn thread_read(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = ThreadId::new(required_str(args, &["threadId", "thread_id"])?);
        let limit = optional_u64(args, &["limit"])?;
        self.ensure_thread_in_project(&thread_id)?;
        let mut detail = self
            .orchestrator
            .get_thread_detail(&thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Thread {thread_id} not found.")))?;
        if let Some(n) = limit {
            let n = n as usize;
            if detail.items.len() > n {
                detail.items = detail.items.split_off(detail.items.len() - n);
            }
        }
        // Only the returned suffix counts. Reading the shell, a live stream,
        // or a follow-up on the same child thread cannot acknowledge a result.
        // Resolve each returned terminal item's run_id -> delegated_task_id so follow-up
        // runs on a reused Worker thread still acknowledge earlier completed tasks accurately.
        if !detail.items.is_empty() && thread_id != self.scope.parent_thread_id {
            let mut candidate_run_ids = std::collections::BTreeSet::new();
            for item in &detail.items {
                match item {
                    TurnItem::AssistantMessage {
                        run_id: Some(id),
                        text,
                        streaming: false,
                        ..
                    } if !text.trim().is_empty() => {
                        candidate_run_ids.insert(id.clone());
                    }
                    TurnItem::Error {
                        run_id: Some(id),
                        message,
                        ..
                    } if !message.trim().is_empty() => {
                        candidate_run_ids.insert(id.clone());
                    }
                    _ => {}
                }
            }
            let matching_tasks: Vec<cgear_contracts::DelegatedTaskRecord> = {
                let db = self
                    .orchestrator
                    .db()
                    .lock()
                    .map_err(|_| McpToolError::internal("database lock poisoned"))?;
                let conn = db.connection();
                let mut found = Vec::new();
                for rid in &candidate_run_ids {
                    if let Some(task) =
                        ProjectionStore::find_delegated_task_by_child_run_id(conn, rid)
                            .map_err(|e| McpToolError::internal(e.to_string()))?
                    {
                        found.push(task);
                    }
                }
                found
            };
            for task in matching_tasks {
                if task.parent_thread_id == self.scope.parent_thread_id
                    && task.status.is_terminal()
                    && task.notification_disposed_at.is_none()
                    && let Some(run_id) = &task.child_run_id
                    && detail
                        .runs
                        .iter()
                        .any(|r| r.id == *run_id && r.status == task.status)
                    && detail.items.iter().any(|item| match item {
                        TurnItem::AssistantMessage {
                            run_id: Some(id),
                            text,
                            streaming: false,
                            ..
                        } if task.status == cgear_contracts::RunStatus::Completed => {
                            id == run_id && !text.trim().is_empty()
                        }
                        TurnItem::Error {
                            run_id: Some(id),
                            message,
                            ..
                        } if task.status == cgear_contracts::RunStatus::Failed => {
                            id == run_id && !message.trim().is_empty()
                        }
                        _ => false,
                    })
                {
                    self.orchestrator
                        .mark_delegated_task_delivered_by(
                            &task.task_id,
                            Some(&self.scope.parent_run_id),
                        )
                        .await
                        .map_err(|e| McpToolError::internal(e.to_string()))?;
                }
            }
        }
        serde_json::to_value(&detail).map_err(|e| McpToolError::internal(e.to_string()))
    }

    async fn thread_send(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = ThreadId::new(required_str(args, &["threadId", "thread_id"])?);
        let text = required_str(args, &["text"])?;
        let mode = optional_str(args, &["mode"])?.unwrap_or_else(|| "auto".to_owned());
        let fresh_context = optional_bool(args, &["freshContext", "fresh_context"])?.unwrap_or(false);
        self.ensure_thread_accessible(&thread_id)?;

        let target = self
            .orchestrator
            .get_thread_shell(&thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Thread {thread_id} not found.")))?;
        if target.context_policy == cgear_contracts::ThreadContextPolicy::Blind {
            return Err(McpToolError::forbidden(
                "Blind context-policy Worker threads do not accept cross-thread agent messages.",
            ));
        }
        let active_run = target.active_run_id.clone().filter(|_| {
            matches!(
                target.status,
                ThreadStatus::Running | ThreadStatus::WaitingApproval
            )
        });
        let access = self.resolve_tool_access()?;
        if matches!(access.role, ThreadToolRole::TopicLead { .. }) {
            if target.lineage.parent_thread_id.as_ref() != Some(&self.scope.parent_thread_id) {
                return Err(McpToolError::forbidden(
                    "Topic Lead can only steer its own authorized Topic Worker threads.",
                ));
            }
            if active_run.is_none() {
                return Err(McpToolError::invalid(
                    "Worker thread is idle; use `delegate_task` with `targetThreadId` so the follow-up creates a tracked DelegatedTask and reports back to the Lead.",
                ));
            }
            if mode != "steer" {
                return Err(McpToolError::invalid(
                    "For a running Topic Worker, `cgear_thread_send` only supports lightweight `mode: \"steer\"`; wait for completion and use `delegate_task` with `targetThreadId` for tracked follow-ups.",
                ));
            }
        }
        let (ceiling, caller_session_id) = if matches!(access.role, ThreadToolRole::TopicLead { .. }) {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let grant = ProjectionStore::get_run(db.connection(), &self.scope.parent_run_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .and_then(|r| r.delegation_grant);
            (
                grant
                    .as_ref()
                    .map(|g| g.runtime_ceiling)
                    .unwrap_or(self.scope.effective_runtime_mode),
                grant.and_then(|g| g.granted_by_session_id),
            )
        } else {
            (self.scope.effective_runtime_mode, None)
        };

        match mode.as_str() {
            "steer" if active_run.is_some() => {
                let target_run_id = active_run.expect("checked active run");
                let receipt = self
                    .orchestrator
                    .dispatch_with_session(
                        OrchestrationCommand::RunSteer {
                            command_id: cgear_contracts::CommandId::generate(),
                            thread_id: thread_id.clone(),
                            target_run_id: target_run_id.clone(),
                            text,
                            created_by: Actor::Agent,
                            creation_source: CreationSource::Mcp,
                        },
                        ceiling,
                        caller_session_id,
                    )
                    .await
                    .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
                if receipt.status == CommandReceiptStatus::Rejected {
                    return Err(McpToolError::new(
                        "orchestration_error",
                        receipt.error.unwrap_or_else(|| "steer rejected".to_owned()),
                    ));
                }
                Ok(json!({
                    "threadId": thread_id,
                    "mode": "steer",
                    "targetRunId": target_run_id,
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                }))
            }
            "restart" => {
                let run_id = RunId::generate();
                let receipt = self
                    .orchestrator
                    .dispatch_with_ceiling(
                        OrchestrationCommand::RunSendMessage {
                            command_id: cgear_contracts::CommandId::generate(),
                            thread_id: thread_id.clone(),
                            run_id: run_id.clone(),
                            text,
                            created_by: Actor::Agent,
                            creation_source: CreationSource::Mcp,
                            sender_thread_id: Some(self.scope.parent_thread_id.clone()),
                            model_selection: None,
                            queue_if_running: false,
                            fresh_context,
                            restart_active: true,
                            attachments: Vec::new(),
                            output_schema: None,
                        },
                        ceiling,
                    )
                    .await
                    .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
                if receipt.status == CommandReceiptStatus::Rejected {
                    return Err(McpToolError::new(
                        "orchestration_error",
                        receipt.error.unwrap_or_else(|| "send rejected".to_owned()),
                    ));
                }
                Ok(json!({
                    "threadId": thread_id,
                    "mode": "restart",
                    "runId": run_id,
                    "freshContext": fresh_context,
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                }))
            }
            "auto" | "queue" | "steer" => {
                let run_id = RunId::generate();
                let queue_if_running = mode == "queue" || (mode == "auto" && active_run.is_some());
                let receipt = self
                    .orchestrator
                    .dispatch_with_ceiling(
                        OrchestrationCommand::RunSendMessage {
                            command_id: cgear_contracts::CommandId::generate(),
                            thread_id: thread_id.clone(),
                            run_id: run_id.clone(),
                            text,
                            created_by: Actor::Agent,
                            creation_source: CreationSource::Mcp,
                            sender_thread_id: Some(self.scope.parent_thread_id.clone()),
                            model_selection: None,
                            queue_if_running,
                            fresh_context,
                            restart_active: false,
                            attachments: Vec::new(),
                            output_schema: None,
                        },
                        ceiling,
                    )
                    .await
                    .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
                if receipt.status == CommandReceiptStatus::Rejected {
                    return Err(McpToolError::new(
                        "orchestration_error",
                        receipt.error.unwrap_or_else(|| "send rejected".to_owned()),
                    ));
                }
                Ok(json!({
                    "threadId": thread_id,
                    "mode": mode,
                    "runId": run_id,
                    "freshContext": fresh_context,
                    "queued": queue_if_running && active_run.is_some(),
                    "commandId": receipt.command_id,
                    "status": receipt.status,
                }))
            }
            other => Err(McpToolError::invalid(format!(
                "Unknown send mode `{other}`; expected auto, queue, steer, or restart."
            ))),
        }
    }

    async fn thread_interrupt(&self, args: &Value) -> Result<Value, McpToolError> {
        let thread_id = ThreadId::new(required_str(args, &["threadId", "thread_id"])?);
        let run_id = optional_str(args, &["runId", "run_id"])?.map(RunId::new);
        let reason = optional_str(args, &["reason"])?;
        self.ensure_thread_accessible(&thread_id)?;
        let receipt = self
            .orchestrator
            .dispatch_with_ceiling(
                OrchestrationCommand::RunInterrupt {
                    command_id: cgear_contracts::CommandId::generate(),
                    thread_id: thread_id.clone(),
                    run_id,
                    reason,
                    hold_queue: None,
                },
                self.scope.effective_runtime_mode,
            )
            .await
            .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "orchestration_error",
                receipt
                    .error
                    .unwrap_or_else(|| "interrupt rejected".to_owned()),
            ));
        }
        Ok(json!({
            "threadId": thread_id,
            "commandId": receipt.command_id,
            "status": receipt.status,
        }))
    }

    fn pending_request_list(&self, args: &Value) -> Result<Value, McpToolError> {
        let requested_thread = optional_str(args, &["threadId", "thread_id"])?.map(ThreadId::new);
        let db = self
            .orchestrator
            .db()
            .lock()
            .map_err(|_| McpToolError::internal("database lock poisoned"))?;
        let conn = db.connection();

        let requests: Vec<RuntimeRequest> = if let Some(child_thread_id) = requested_thread {
            if !is_descendant_thread_of(conn, &self.scope.parent_thread_id, &child_thread_id)? {
                return Err(McpToolError::forbidden(format!(
                    "Thread {child_thread_id} is not a child thread of {}.",
                    self.scope.parent_thread_id
                )));
            }
            ProjectionStore::list_pending_requests(conn, &child_thread_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        } else {
            let mut child_ids = std::collections::BTreeSet::new();
            for task in ProjectionStore::list_delegated_tasks(conn, &self.scope.parent_thread_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
            {
                child_ids.insert(task.child_thread_id);
            }
            for thread in ProjectionStore::list_threads(conn, true)
                .map_err(|e| McpToolError::internal(e.to_string()))?
            {
                if thread.lineage.parent_thread_id.as_ref() == Some(&self.scope.parent_thread_id) {
                    child_ids.insert(thread.id);
                }
            }
            let mut all = Vec::new();
            for child_id in child_ids {
                all.extend(
                    ProjectionStore::list_pending_requests(conn, &child_id)
                        .map_err(|e| McpToolError::internal(e.to_string()))?,
                );
            }
            all
        };

        Ok(json!({ "requests": requests }))
    }

    async fn pending_request_respond(&self, args: &Value) -> Result<Value, McpToolError> {
        let request_id = RequestId::new(required_str(args, &["requestId", "request_id"])?);
        let requested_thread = optional_str(args, &["threadId", "thread_id"])?.map(ThreadId::new);
        let decision = match optional_str(args, &["decision"])? {
            Some(raw) => Some(parse_approval_decision_arg(&raw)?),
            None => None,
        };
        let feedback = optional_str(args, &["feedback"])?;
        let answers = arg_value(args, &["answers"]).cloned();
        if decision.is_none() && answers.is_none() {
            return Err(McpToolError::invalid(
                "cgear_pending_request_respond requires `decision` or `answers`.",
            ));
        }

        let target_thread_id = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let req = ProjectionStore::get_runtime_request(conn, &request_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .ok_or_else(|| {
                    McpToolError::not_found(format!("Runtime request {request_id} not found."))
                })?;
            let tid = requested_thread.unwrap_or_else(|| req.thread_id.clone());
            if req.thread_id != tid {
                return Err(McpToolError::invalid(format!(
                    "Runtime request {request_id} does not belong to thread {tid}."
                )));
            }
            if !is_descendant_thread_of(conn, &self.scope.parent_thread_id, &tid)? {
                return Err(McpToolError::forbidden(format!(
                    "Thread {tid} is not a child thread of {}.",
                    self.scope.parent_thread_id
                )));
            }
            if req.kind != cgear_contracts::RuntimeRequestKind::UserInput {
                return Err(McpToolError::forbidden(format!(
                    "Agents cannot respond to high-risk runtime request {request_id} ({:?}); human action is required.",
                    req.kind
                )));
            }
            tid
        };

        let receipt = self
            .orchestrator
            .dispatch(OrchestrationCommand::RuntimeRequestRespond {
                command_id: CommandId::generate(),
                thread_id: target_thread_id.clone(),
                request_id: request_id.clone(),
                decision,
                feedback,
                answers,
                answered_by: Actor::Agent,
            })
            .await
            .map_err(|e| McpToolError::new("orchestration_error", e.to_string()))?;
        if receipt.status == CommandReceiptStatus::Rejected {
            return Err(McpToolError::new(
                "orchestration_error",
                receipt
                    .error
                    .unwrap_or_else(|| "pending request response rejected".to_owned()),
            ));
        }

        let updated = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            ProjectionStore::get_runtime_request(db.connection(), &request_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        Ok(json!({
            "requestId": request_id,
            "threadId": target_thread_id,
            "commandId": receipt.command_id,
            "status": receipt.status,
            "request": updated,
        }))
    }

    pub(super) fn is_thread_visible_to_caller(
        &self,
        conn: &rusqlite::Connection,
        parent: &ThreadShell,
        target: &ThreadShell,
    ) -> Result<bool, McpToolError> {
        let caller_topic = ProjectionStore::get_topic_by_lead_thread_id(
            conn,
            &self.scope.parent_thread_id,
        )
        .map_err(|e| McpToolError::internal(e.to_string()))?;

        let target_topic_id = if let Some(t) =
            ProjectionStore::get_topic_by_lead_thread_id(conn, &target.id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
        {
            Some(t.id)
        } else if let Some(ref target_parent_id) = target.lineage.parent_thread_id {
            ProjectionStore::get_topic_by_lead_thread_id(conn, target_parent_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .map(|t| t.id)
        } else if let Some(ref source_tid) = target
            .link_origin
            .as_ref()
            .and_then(|o| o.source_topic_id.as_ref())
        {
            Some((*source_tid).clone())
        } else {
            None
        };

        if let Some(topic) = caller_topic {
            if target.id == self.scope.parent_thread_id {
                return Ok(true);
            }
            // Topic Lead can ONLY access its own authorized Topic Workers whose project is still bound.
            return Ok(
                target.lineage.parent_thread_id.as_ref() == Some(&self.scope.parent_thread_id)
                    && target.project_id.as_ref().is_some_and(|pid| {
                        topic.projects.iter().any(|b| &b.project_id == pid)
                    }),
            );
        }

        if let Some(ref t_topic_id) = target_topic_id {
            let caller_is_same_topic_worker = !parent.side_chat
                && parent
                    .lineage
                    .parent_thread_id
                    .as_ref()
                    .and_then(|pid| {
                        ProjectionStore::get_topic_by_lead_thread_id(conn, pid)
                            .ok()
                            .flatten()
                    })
                    .is_some_and(|t| &t.id == t_topic_id);
            if !caller_is_same_topic_worker && target.id != self.scope.parent_thread_id {
                return Ok(false);
            }
        }

        if target.id == parent.id {
            return Ok(true);
        }
        let Some(ref caller_pid) = parent.project_id else {
            return Ok(false);
        };
        Ok(target.project_id.as_ref() == Some(caller_pid))
    }

    fn ensure_thread_in_project(&self, thread_id: &ThreadId) -> Result<ThreadShell, McpToolError> {
        let parent = self.parent_thread()?;
        let target = self
            .orchestrator
            .get_thread_shell(thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
            .ok_or_else(|| McpToolError::not_found(format!("Thread {thread_id} not found.")))?;

        let db = self
            .orchestrator
            .db()
            .lock()
            .map_err(|_| McpToolError::internal("database lock poisoned"))?;
        if !self.is_thread_visible_to_caller(db.connection(), &parent, &target)? {
            return Err(McpToolError::forbidden(
                "Caller is not authorized to access this thread.",
            ));
        }
        Ok(target)
    }

    /// When called by a Topic Lead, enforces that `thread_id` is a child or descendant
    /// thread belonging to that Topic (never the Lead itself or an outside thread) and
    /// returns the target shell. Returns `Ok(None)` for non-Lead callers.
    pub(super) fn ensure_topic_lead_child_scope(
        &self,
        thread_id: &ThreadId,
    ) -> Result<Option<ThreadShell>, McpToolError> {
        let (topic, effective_ceiling) = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let Some(topic) =
                ProjectionStore::get_topic_by_lead_thread_id(conn, &self.scope.parent_thread_id)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
            else {
                return Ok(None);
            };
            let ceiling = ProjectionStore::get_run(conn, &self.scope.parent_run_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .and_then(|r| r.delegation_grant)
                .map(|g| g.runtime_ceiling)
                .unwrap_or(self.scope.effective_runtime_mode);
            (topic, ceiling)
        };

        if thread_id == &self.scope.parent_thread_id {
            return Err(McpToolError::forbidden(
                "Topic Lead cannot target its own Lead thread with this tool.",
            ));
        }

        let target = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            let conn = db.connection();
            let mut current = Some(thread_id.clone());
            let mut visited = std::collections::HashSet::new();
            let mut belongs_to_topic = false;
            let mut first_target: Option<ThreadShell> = None;

            while let Some(tid) = current.take() {
                if !visited.insert(tid.clone()) {
                    break;
                }
                let Some(shell) = ProjectionStore::get_thread_shell(conn, &tid)
                    .map_err(|e| McpToolError::internal(e.to_string()))?
                else {
                    if first_target.is_none() {
                        return Err(McpToolError::not_found(format!(
                            "Thread {thread_id} not found."
                        )));
                    }
                    break;
                };
                if first_target.is_none() {
                    first_target = Some(shell.clone());
                }
                if let Some(ref attached) = shell.attached_topic_id {
                    if attached == &topic.id {
                        belongs_to_topic = true;
                        break;
                    }
                    return Err(McpToolError::forbidden(
                        "Target thread belongs to a different Topic.",
                    ));
                }
                if shell.lineage.parent_thread_id.as_ref() == Some(&topic.lead_thread_id) {
                    belongs_to_topic = true;
                    break;
                }
                current = shell.lineage.parent_thread_id;
            }

            if !belongs_to_topic {
                return Err(McpToolError::forbidden(
                    "Topic Lead can only target child or descendant threads belonging to its own Topic.",
                ));
            }
            first_target.expect("target exists when belongs_to_topic is true")
        };

        if !target.project_id.as_ref().is_some_and(|pid| {
            topic.projects.iter().any(|b| &b.project_id == pid)
        }) {
            return Err(McpToolError::forbidden(
                "Target thread belongs to a project that is not bound to this Topic.",
            ));
        }

        if target.runtime_mode.is_above(effective_ceiling) {
            return Err(McpToolError::forbidden(
                "Target thread runtime mode is above this session's ceiling.",
            ));
        }

        Ok(Some(target))
    }

    pub(super) fn effective_target_runtime_ceiling(
        &self,
        target: &ThreadShell,
    ) -> Result<RuntimeMode, McpToolError> {
        let db = self
            .orchestrator
            .db()
            .lock()
            .map_err(|_| McpToolError::internal("database lock poisoned"))?;
        let conn = db.connection();
        if let Some(topic) =
            ProjectionStore::get_topic_by_lead_thread_id(conn, &self.scope.parent_thread_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
            && target.lineage.parent_thread_id.as_ref() == Some(&self.scope.parent_thread_id)
            && target.project_id.as_ref().is_some_and(|pid| {
                topic.projects.iter().any(|b| &b.project_id == pid)
            })
        {
            return Ok(ProjectionStore::get_run(conn, &self.scope.parent_run_id)
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .and_then(|r| r.delegation_grant)
                .map(|g| narrow_runtime_mode(g.runtime_ceiling, topic.worker_runtime_ceiling))
                .unwrap_or(self.scope.effective_runtime_mode));
        }
        Ok(self.scope.effective_runtime_mode)
    }

    fn ensure_thread_accessible(&self, thread_id: &ThreadId) -> Result<(), McpToolError> {
        let target = self.ensure_thread_in_project(thread_id)?;
        if thread_id != &self.scope.parent_thread_id
            && target
                .runtime_mode
                .is_above(self.effective_target_runtime_ceiling(&target)?)
        {
            return Err(McpToolError::forbidden(
                "Target thread runtime mode is above this session's ceiling.",
            ));
        }
        Ok(())
    }

    #[inline(never)]
    fn resolve_preset_application(
        &self,
        args: &Value,
    ) -> Result<Option<Box<PresetApplication>>, McpToolError> {
        let Some(needle) = optional_str(args, &["presetId", "preset_id", "preset"])? else {
            return Ok(None);
        };
        let preset = self.find_worker_preset(&needle)?;
        if has_any_arg(args, &["targetThreadId", "target_thread_id"]) {
            return Err(McpToolError::invalid(
                "Worker presets apply to new Workers; omit `presetId` when reusing `targetThreadId`.",
            ));
        }
        if has_any_arg(args, &["environmentId", "environment_id", "linkId", "link_id"]) {
            return Err(McpToolError::invalid(
                "Worker presets run on this machine; omit `presetId` for cross-machine delegation.",
            ));
        }
        let (merged, overrides) = apply_worker_preset(args, &preset);
        Ok(Some(Box::new(PresetApplication {
            args: merged,
            cap: preset.runtime_ceiling,
            snapshot: Box::new(cgear_contracts::DelegatedTaskPreset {
                preset_id: preset.id,
                name: preset.name,
                revision: preset.revision,
                responsibility: preset.responsibility,
                overrides,
            }),
        })))
    }

    fn find_worker_preset(
        &self,
        needle: &str,
    ) -> Result<cgear_contracts::WorkerPreset, McpToolError> {
        let presets = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            SettingsStore::list_worker_presets(db.connection())
                .map_err(|e| McpToolError::internal(e.to_string()))?
        };
        let needle = needle.trim();
        if let Some(found) = presets
            .iter()
            .find(|p| p.id == needle || p.name.eq_ignore_ascii_case(needle))
        {
            return Ok(found.clone());
        }
        let names = presets
            .iter()
            .map(|p| p.name.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        Err(McpToolError::not_found(format!(
            "Worker preset `{needle}` not found. Saved presets: {}",
            if names.is_empty() { "none" } else { &names }
        )))
    }

    async fn resolve_model_selection(&self, args: &Value) -> Result<ModelSelection, McpToolError> {
        let target_obj = arg_value(args, &["target"]).and_then(Value::as_object);
        let requested_provider = optional_str(
            args,
            &[
                "providerInstanceId",
                "provider_instance_id",
                "provider",
                "driverKind",
                "driver_kind",
            ],
        )?
        .or_else(|| {
            target_obj.and_then(|obj| {
                obj.get("providerInstanceId")
                    .or_else(|| obj.get("driverKind"))
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
        });
        let requested_model = optional_str(args, &["model"])?.or_else(|| {
            target_obj.and_then(|obj| obj.get("model").and_then(Value::as_str).map(str::to_owned))
        });
        let thinking = optional_str(args, &["thinking"])?;
        let reasoning_effort = optional_str(args, &["reasoningEffort", "reasoning_effort"])?;
        let thought_level = optional_str(args, &["thought_level", "thoughtLevel"])?;
        let descriptors = self.registry.list_descriptors().await;

        let provider = if let Some(ref requested) = requested_provider {
            let needle = requested.trim().to_ascii_lowercase();
            descriptors.iter().find(|p| {
                p.enabled
                    && (p.instance_id.as_str().eq_ignore_ascii_case(&needle)
                        || format!("{:?}", p.driver).eq_ignore_ascii_case(&needle))
            })
        } else if let Some(ref model) = requested_model {
            descriptors
                .iter()
                .find(|p| p.enabled && p.models.iter().any(|m| m.id == *model))
                .or_else(|| descriptors.iter().find(|p| p.enabled))
        } else {
            descriptors
                .iter()
                .find(|p| p.enabled && !p.models.is_empty())
                .or_else(|| descriptors.iter().find(|p| p.enabled))
        };
        let Some(provider) = provider else {
            return Err(McpToolError::new(
                "provider_unavailable",
                match requested_provider {
                    Some(req) => format!("Provider `{req}` is not registered or enabled."),
                    None => "No enabled provider is registered.".to_owned(),
                },
            ));
        };

        let model_id = match requested_model {
            Some(model) => {
                if provider.models.is_empty() || provider.models.iter().any(|info| info.id == model)
                {
                    model
                } else {
                    let available = provider
                        .models
                        .iter()
                        .map(|info| info.id.as_str())
                        .collect::<Vec<_>>()
                        .join(", ");
                    return Err(McpToolError::new(
                        "model_unavailable",
                        format!(
                            "Model `{model}` is not advertised by provider `{}`. Available: {available}",
                            provider.instance_id
                        ),
                    ));
                }
            }
            None => provider
                .models
                .iter()
                .find(|info| info.is_default == Some(true))
                .map(|info| info.id.clone())
                .or_else(|| provider.models.first().map(|info| info.id.clone()))
                .unwrap_or_else(|| "default".to_owned()),
        };

        let mut options = Vec::new();
        if let Some(opts_obj) = target_obj
            .and_then(|obj| obj.get("options"))
            .or_else(|| arg_value(args, &["options"]))
            .and_then(Value::as_object)
        {
            for (key, value) in opts_obj {
                if let Some(s) = value.as_str() {
                    options.push(ProviderOptionSelection {
                        id: key.clone(),
                        value: ProviderOptionValue::String(s.to_owned()),
                    });
                } else if let Some(b) = value.as_bool() {
                    options.push(ProviderOptionSelection {
                        id: key.clone(),
                        value: ProviderOptionValue::Bool(b),
                    });
                }
            }
        }

        let explicit_effort: Option<(&str, String)> = if let Some(v) = reasoning_effort {
            Some(("reasoningEffort", v))
        } else if let Some(v) = thought_level {
            Some(("thought_level", v))
        } else {
            thinking.map(|v| ("thinking", v))
        };

        if let Some((requested_key, level)) = explicit_effort {
            let model_info = provider.models.iter().find(|info| info.id == model_id);
            let target_opt = model_info.and_then(|info| {
                info.options
                    .iter()
                    .find(|opt| opt.id == requested_key)
                    .or_else(|| {
                        info.options.iter().find(|opt| {
                            matches!(
                                opt.id.as_str(),
                                "thinking" | "reasoningEffort" | "thought_level"
                            )
                        })
                    })
            });
            let option_id = target_opt
                .map(|opt| opt.id.clone())
                .unwrap_or_else(|| requested_key.to_owned());
            if let Some(opt) = target_opt {
                let allowed: Vec<&str> = opt
                    .values
                    .iter()
                    .filter_map(|value| match value {
                        ProviderOptionValue::String(s) => Some(s.as_str()),
                        ProviderOptionValue::Bool(_) => None,
                    })
                    .collect();
                if !allowed.is_empty() && !allowed.iter().any(|v| *v == level) {
                    return Err(McpToolError::invalid(format!(
                        "Invalid `{option_id}` value `{level}` for model `{model_id}`. Allowed: {}",
                        allowed.join(", ")
                    )));
                }
            } else if option_id == "thinking" && !is_pi_thinking_level(&level) {
                return Err(McpToolError::invalid(format!(
                    "Invalid thinking level `{level}`. Allowed: {}",
                    PI_THINKING_LEVELS.join(", ")
                )));
            }
            options.retain(|opt| opt.id != option_id);
            options.push(ProviderOptionSelection {
                id: option_id,
                value: ProviderOptionValue::String(level),
            });
        }

        Ok(ModelSelection {
            instance_id: provider.instance_id.clone(),
            model: model_id,
            options,
        })
    }
}

// `orchestrator_capabilities` needs the async provider catalog; keep the trait object clean
// by having `call_tool` special-case it through `capabilities_full`.
impl OrchestratorMcpService {
    pub async fn capabilities_tool(&self, args: &Value) -> Result<Value, McpToolError> {
        let search = optional_str(args, &["search"])?
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());
        let max_per_provider = optional_u64(args, &["limit"])?
            .map(|n| (n as usize).clamp(1, 200))
            .unwrap_or(if search.is_some() { 20 } else { 5 });

        let raw_providers = self.registry.list_descriptors().await;
        let providers: Vec<Value> = raw_providers
            .into_iter()
            .map(|provider| {
                let total_models = provider.models.len();
                let provider_matches_search = search.as_ref().is_some_and(|needle| {
                    provider.instance_id.as_str().to_ascii_lowercase().contains(needle)
                        || provider.display_name.to_ascii_lowercase().contains(needle)
                });
                let mut filtered: Vec<_> = provider
                    .models
                    .into_iter()
                    .filter(|m| {
                        let Some(ref needle) = search else {
                            return true;
                        };
                        if provider_matches_search {
                            return true;
                        }
                        m.id.to_ascii_lowercase().contains(needle)
                            || m.label
                                .as_deref()
                                .is_some_and(|l| l.to_ascii_lowercase().contains(needle))
                            || m.description
                                .as_deref()
                                .is_some_and(|d| d.to_ascii_lowercase().contains(needle))
                    })
                    .collect();

                // Always prioritize default models first when truncating.
                filtered.sort_by_key(|m| {
                    if m.is_default == Some(true) {
                        0
                    } else if m.id == "default" || m.id == "antigravity-default" {
                        1
                    } else {
                        2
                    }
                });
                let truncated = filtered.len() > max_per_provider;
                filtered.truncate(max_per_provider);

                json!({
                    "instanceId": provider.instance_id,
                    "driver": provider.driver,
                    "displayName": provider.display_name,
                    "enabled": provider.enabled,
                    "status": provider.status,
                    "capabilities": provider.capabilities,
                    "totalModels": total_models,
                    "truncated": truncated,
                    "models": filtered,
                })
            })
            .collect();

        let max_rank = self.scope.effective_runtime_mode.rank();
        let runtime_modes: Vec<&'static str> = [
            RuntimeMode::ApprovalRequired,
            RuntimeMode::AutoAcceptEdits,
            RuntimeMode::Auto,
            RuntimeMode::FullAccess,
        ]
        .into_iter()
        .filter(|mode| mode.rank() <= max_rank)
        .map(runtime_mode_to_str)
        .collect();
        let access = self.resolve_tool_access()?;
        let mut eager_tools = Vec::new();
        let mut deferred_tools = Vec::new();
        let mut unavailable_tools = Vec::new();
        for spec in TOOL_SPECS {
            if let Some(reason) = access.unavailability_reason(spec) {
                unavailable_tools.push(json!({
                    "name": spec.name,
                    "reason": reason,
                }));
            } else {
                match spec.exposure {
                    ToolExposure::Eager => eager_tools.push(spec.name),
                    ToolExposure::Deferred => deferred_tools.push(spec.name),
                }
            }
        }
        let worker_presets: Vec<Value> = {
            let db = self
                .orchestrator
                .db()
                .lock()
                .map_err(|_| McpToolError::internal("database lock poisoned"))?;
            SettingsStore::list_worker_presets(db.connection())
                .map_err(|e| McpToolError::internal(e.to_string()))?
                .into_iter()
                .map(|preset| {
                    json!({
                        "presetId": preset.id,
                        "name": preset.name,
                        "responsibility": preset.responsibility,
                        "modelSelection": preset.model_selection,
                        "runtimeCeiling": preset.runtime_ceiling.map(runtime_mode_to_str),
                        "interactionMode": preset.interaction_mode,
                        "isolation": preset.isolation,
                        "blind": preset.blind,
                        "revision": preset.revision,
                    })
                })
                .collect()
        };
        Ok(json!({
            "parentThreadId": self.scope.parent_thread_id,
            "parentRunId": self.scope.parent_run_id,
            "maxRuntimeMode": runtime_mode_to_str(self.scope.effective_runtime_mode),
            "workerPresets": worker_presets,
            "runtimeModes": runtime_modes,
            "thinkingLevels": PI_THINKING_LEVELS,
            "note": "Short model list shown per provider. Pass `search` to filter large catalogs; any advertised catalog model works with delegate_task.",
            "toolCatalog": {
                "instanceId": access.instance_id,
                "instanceStatus": access.instance_status.as_str(),
                "isSubagent": access.is_subagent,
                "eagerTools": eager_tools,
                "deferredTools": deferred_tools,
                "unavailableTools": unavailable_tools,
                "toolOverridesSupported": false,
                "maxSearchResults": MAX_TOOL_SEARCH_RESULTS,
                "maxProxySchemaBytes": MAX_PROXY_SCHEMA_BYTES,
            },
            "providers": providers,
        }))
    }
}

const PRESET_MODEL_KEYS: &[&str] = &[
    "providerInstanceId",
    "provider_instance_id",
    "provider",
    "driverKind",
    "driver_kind",
    "model",
    "target",
];
const PRESET_EFFORT_KEYS: &[&str] = &[
    "thinking",
    "reasoningEffort",
    "reasoning_effort",
    "thought_level",
    "thoughtLevel",
    "options",
];

fn has_any_arg(args: &Value, keys: &[&str]) -> bool {
    keys.iter()
        .any(|key| args.get(*key).is_some_and(|value| !value.is_null()))
}

/// Fills `delegate_task` arguments the caller left unset from a Worker preset and lists the
/// preset fields the caller overrode. The runtime cap is applied separately because it narrows
/// rather than fills. A blind preset always stays blind.
fn apply_worker_preset(args: &Value, preset: &cgear_contracts::WorkerPreset) -> (Value, Vec<String>) {
    let mut merged = args.clone();
    let mut overrides = Vec::new();
    let Some(map) = merged.as_object_mut() else {
        return (merged, overrides);
    };
    if let Some(ref selection) = preset.model_selection {
        if has_any_arg(args, PRESET_MODEL_KEYS) {
            overrides.push("model".to_owned());
        } else {
            map.insert("providerInstanceId".to_owned(), json!(selection.instance_id));
            map.insert("model".to_owned(), json!(selection.model));
            if has_any_arg(args, PRESET_EFFORT_KEYS) {
                overrides.push("thinking".to_owned());
            } else if !selection.options.is_empty() {
                let options: serde_json::Map<String, Value> = selection
                    .options
                    .iter()
                    .map(|opt| {
                        let value = match &opt.value {
                            ProviderOptionValue::String(s) => json!(s),
                            ProviderOptionValue::Bool(b) => json!(b),
                        };
                        (opt.id.clone(), value)
                    })
                    .collect();
                map.insert("options".to_owned(), Value::Object(options));
            }
        }
    }
    if preset.runtime_ceiling.is_some()
        && has_any_arg(args, &["runtimeMode", "runtime_mode"])
    {
        overrides.push("runtimeMode".to_owned());
    }
    if let Some(mode) = preset.interaction_mode {
        if has_any_arg(args, &["interactionMode", "interaction_mode"]) {
            overrides.push("interactionMode".to_owned());
        } else {
            map.insert("interactionMode".to_owned(), json!(mode));
        }
    }
    if let Some(isolation) = preset.isolation {
        if has_any_arg(args, &["isolation"]) {
            overrides.push("isolation".to_owned());
        } else {
            map.insert("isolation".to_owned(), json!(isolation));
        }
    }
    if preset.blind {
        map.remove("context_policy");
        map.insert("contextPolicy".to_owned(), json!("blind"));
    }
    if !has_any_arg(args, &["role"]) {
        map.insert("role".to_owned(), json!(preset.name));
    }
    (merged, overrides)
}

/// A Worker preset merged into one `delegate_task` call.
struct PresetApplication {
    args: Value,
    cap: Option<RuntimeMode>,
    snapshot: Box<cgear_contracts::DelegatedTaskPreset>,
}

/// Names the preset when its own model is unavailable, so the Lead asks instead of substituting.
#[inline(never)]
fn preset_model_error(app: Option<&PresetApplication>, err: McpToolError) -> McpToolError {
    match app {
        Some(app) if !app.snapshot.overrides.iter().any(|f| f == "model") => McpToolError::new(
            err.code,
            format!(
                "Worker preset `{}`: {} Ask the user to pick another model or update the preset; do not substitute one silently.",
                app.snapshot.name, err.message
            ),
        ),
        _ => err,
    }
}

fn task_json_with(
    task: &cgear_contracts::DelegatedTaskRecord,
    extra: Value,
) -> Result<Value, McpToolError> {
    let mut base = serde_json::to_value(task).map_err(|e| McpToolError::internal(e.to_string()))?;
    if let (Value::Object(map), Value::Object(extras)) = (&mut base, extra) {
        for (key, value) in extras {
            map.insert(key, value);
        }
    }
    Ok(base)
}

fn derive_title(task: &str) -> String {
    let first_line = task
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("Delegated task");
    let cleaned = first_line.trim_start_matches('#').trim();
    let title: String = cleaned.chars().take(80).collect();
    if title.is_empty() {
        "Delegated task".to_owned()
    } else {
        title
    }
}

fn parse_runtime_mode_arg(raw: &str) -> Result<RuntimeMode, McpToolError> {
    runtime_mode_from_str(raw).ok_or_else(|| {
        McpToolError::invalid(format!(
            "Invalid runtimeMode `{raw}`; expected approval-required, auto-accept-edits, auto, or full-access."
        ))
    })
}

pub(crate) fn sync_remote_attention_to_local(
    orchestrator: &Orchestrator,
    task_id: &DelegatedTaskId,
    parent_thread_id: &ThreadId,
    peer_environment_id: &cgear_contracts::EnvironmentId,
    detail: &cgear_contracts::ThreadDetail,
) {
    let remote_attention: Vec<cgear_contracts::PendingAttentionItem> = {
        let Ok(db) = orchestrator.db().lock() else {
            return;
        };
        let source_topic_id = ProjectionStore::get_topic_by_lead_thread_id(
            db.connection(),
            parent_thread_id,
        )
        .ok()
        .flatten()
        .map(|t| t.id);

        let mut synced = Vec::new();
        for req in &detail.pending_requests {
            let request_kind = match req.kind {
                cgear_contracts::RuntimeRequestKind::Command => {
                    cgear_contracts::AttentionRequestKind::Command
                }
                cgear_contracts::RuntimeRequestKind::FileChange => {
                    cgear_contracts::AttentionRequestKind::FileChange
                }
                cgear_contracts::RuntimeRequestKind::FileRead => {
                    cgear_contracts::AttentionRequestKind::FileRead
                }
                cgear_contracts::RuntimeRequestKind::Permission => {
                    cgear_contracts::AttentionRequestKind::Permission
                }
                cgear_contracts::RuntimeRequestKind::McpElicitation => {
                    cgear_contracts::AttentionRequestKind::McpElicitation
                }
                cgear_contracts::RuntimeRequestKind::UserInput => {
                    cgear_contracts::AttentionRequestKind::UserInput
                }
            };
            let title = req
                .tool_name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| format!("Remote: {}", detail.thread.title));
            let summary = req
                .prompt
                .as_deref()
                .or(req.reason.as_deref())
                .filter(|s| !s.trim().is_empty())
                .map(ToOwned::to_owned);
            synced.push(cgear_contracts::PendingAttentionItem {
                topic_id: source_topic_id.clone(),
                target_environment_id: Some(peer_environment_id.clone()),
                thread_id: detail.thread.id.clone(),
                request_kind,
                request_id: req.id.to_string(),
                title,
                summary,
                created_at: req.created_at.clone(),
                interrupted_summary: None,
                pause_reason: None,
                topic_ask: None,
                topic_handoff: None,
                acceptance_decision: None,
            });
        }
        for item in &detail.items {
            if let TurnItem::SecretRequest {
                request_id,
                label,
                reason,
                status: cgear_contracts::SecretRequestStatus::Pending,
                created_at,
                ..
            } = item
            {
                synced.push(cgear_contracts::PendingAttentionItem {
                    topic_id: source_topic_id.clone(),
                    target_environment_id: Some(peer_environment_id.clone()),
                    thread_id: detail.thread.id.clone(),
                    request_kind: cgear_contracts::AttentionRequestKind::SecretRequest,
                    request_id: request_id.to_string(),
                    title: if !label.trim().is_empty() {
                        label.clone()
                    } else {
                        "Secret requested".to_owned()
                    },
                    summary: (!reason.trim().is_empty()).then(|| reason.clone()),
                    created_at: created_at.clone(),
                    interrupted_summary: None,
                    pause_reason: None,
                    topic_ask: None,
                    topic_handoff: None,
                    acceptance_decision: None,
                });
            }
        }
        synced
    };

    {
        let Ok(db) = orchestrator.db().lock() else {
            return;
        };
        if let Err(error) = PeerStore::update_remote_delegation_attention(
            db.connection(), task_id, &remote_attention,
        ) {
            tracing::warn!(%task_id, %error, "failed to store remote delegation attention");
            return;
        }
    }
    // Peer updates share the local event cursor, so serialize the read and broadcast
    // with local refreshes after releasing the writer.
    orchestrator.publish_attention_snapshot();
}

fn remote_delegation_json(record: &RemoteDelegationRecord) -> Value {
    let work_state = if record.status.is_terminal() {
        DelegatedTaskWorkState::ResultAvailable
    } else {
        DelegatedTaskWorkState::Working
    };
    json!({
        "taskId": record.task_id,
        "parentThreadId": record.parent_thread_id,
        "parentRunId": record.parent_run_id,
        "targetEnvironmentId": record.target_environment_id,
        "childThreadId": record.remote_thread_id,
        "childRunId": record.remote_run_id,
        "status": record.status,
        "workState": work_state,
        "summary": record.summary,
        "remote": true,
        "createdAt": record.created_at,
        "updatedAt": record.updated_at,
    })
}

fn is_descendant_thread_of(
    conn: &rusqlite::Connection,
    parent_thread_id: &ThreadId,
    candidate_thread_id: &ThreadId,
) -> Result<bool, McpToolError> {
    if candidate_thread_id == parent_thread_id {
        return Ok(false);
    }
    if let Some(task) =
        ProjectionStore::find_delegated_task_by_child_thread(conn, candidate_thread_id)
            .map_err(|e| McpToolError::internal(e.to_string()))?
        && &task.parent_thread_id == parent_thread_id
    {
        return Ok(true);
    }
    let mut cursor = candidate_thread_id.clone();
    for _ in 0..16 {
        let Some(shell) = ProjectionStore::get_thread_shell(conn, &cursor)
            .map_err(|e| McpToolError::internal(e.to_string()))?
        else {
            return Ok(false);
        };
        let Some(next_parent) = shell.lineage.parent_thread_id else {
            return Ok(false);
        };
        if &next_parent == parent_thread_id {
            return Ok(true);
        }
        cursor = next_parent;
    }
    Ok(false)
}

fn parse_approval_decision_arg(raw: &str) -> Result<ApprovalDecision, McpToolError> {
    match raw.trim().to_ascii_lowercase().replace('-', "_").as_str() {
        "accept" | "approve" | "allow" => Ok(ApprovalDecision::Accept),
        "acceptforsession" | "accept_for_session" => Ok(ApprovalDecision::AcceptForSession),
        "acceptalways" | "accept_always" => Ok(ApprovalDecision::AcceptAlways),
        "decline" | "deny" | "reject" => Ok(ApprovalDecision::Decline),
        "cancel" => Ok(ApprovalDecision::Cancel),
        other => Err(McpToolError::invalid(format!(
            "Invalid decision `{other}`; expected accept, acceptForSession, acceptAlways, decline, or cancel."
        ))),
    }
}

fn parse_isolation_arg(raw: &str) -> Result<WorkspaceMode, McpToolError> {
    match raw {
        "shared" => Ok(WorkspaceMode::Shared),
        "worktree" => Ok(WorkspaceMode::Worktree),
        other => Err(McpToolError::invalid(format!(
            "Invalid isolation `{other}`; expected shared or worktree."
        ))),
    }
}

fn parse_interaction_mode_arg(raw: &str) -> Result<InteractionMode, McpToolError> {
    match raw {
        "default" => Ok(InteractionMode::Default),
        "plan" => Ok(InteractionMode::Plan),
        other => Err(McpToolError::invalid(format!(
            "Invalid interactionMode `{other}`; expected default or plan."
        ))),
    }
}

fn arg_value<'a>(args: &'a Value, names: &[&str]) -> Option<&'a Value> {
    let obj = args.as_object()?;
    names
        .iter()
        .find_map(|name| obj.get(*name))
        .filter(|value| !value.is_null())
}

fn required_str(args: &Value, names: &[&str]) -> Result<String, McpToolError> {
    match arg_value(args, names).and_then(Value::as_str) {
        Some(value) if !value.trim().is_empty() => Ok(value.to_owned()),
        _ => Err(McpToolError::invalid(format!(
            "Missing required string argument `{}`.",
            names[0]
        ))),
    }
}

fn optional_str(args: &Value, names: &[&str]) -> Result<Option<String>, McpToolError> {
    match arg_value(args, names) {
        None => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(_) => Err(McpToolError::invalid(format!(
            "Argument `{}` must be a string.",
            names[0]
        ))),
    }
}

fn optional_bool(args: &Value, names: &[&str]) -> Result<Option<bool>, McpToolError> {
    match arg_value(args, names) {
        None => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(McpToolError::invalid(format!(
            "Argument `{}` must be a boolean.",
            names[0]
        ))),
    }
}

fn optional_u64(args: &Value, names: &[&str]) -> Result<Option<u64>, McpToolError> {
    match arg_value(args, names) {
        None => Ok(None),
        Some(Value::Number(n)) => n.as_u64().map(Some).ok_or_else(|| {
            McpToolError::invalid(format!(
                "Argument `{}` must be a non-negative integer.",
                names[0]
            ))
        }),
        Some(_) => Err(McpToolError::invalid(format!(
            "Argument `{}` must be a non-negative integer.",
            names[0]
        ))),
    }
}

fn optional_str_array(args: &Value, names: &[&str]) -> Result<Option<Vec<String>>, McpToolError> {
    let Some(val) = arg_value(args, names) else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    let arr = val.as_array().ok_or_else(|| {
        McpToolError::invalid(format!(
            "Argument `{}` must be an array of strings.",
            names[0]
        ))
    })?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let s = item.as_str().ok_or_else(|| {
            McpToolError::invalid(format!(
                "Argument `{}` entries must be strings.",
                names[0]
            ))
        })?;
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            out.push(trimmed.to_owned());
        }
    }
    Ok(Some(out))
}

fn parse_pr_states_filter(
    raw: &[String],
) -> Result<Vec<cgear_contracts::PullRequestState>, McpToolError> {
    let mut out = Vec::with_capacity(raw.len());
    for s in raw {
        match s.to_ascii_lowercase().as_str() {
            "open" => out.push(cgear_contracts::PullRequestState::Open),
            "closed" => out.push(cgear_contracts::PullRequestState::Closed),
            "merged" => out.push(cgear_contracts::PullRequestState::Merged),
            other => {
                return Err(McpToolError::invalid(format!(
                    "Invalid PR state `{other}`. Expected open, closed, or merged."
                )));
            }
        }
    }
    Ok(out)
}

/// Complete MCP tool catalog, eager tools first followed by deferred tools.
pub fn all_tool_definitions() -> Vec<Value> {
    let mut defs = vec![
        json!({
            "name": "orchestrator_capabilities",
            "description": "List registered providers, short list of models (pass `search` to find others in large catalogs), options, and runtime modes for delegate_task.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "search": { "type": "string", "description": "Optional case-insensitive substring filter for provider or model IDs/labels." },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200, "description": "Max models returned per provider (defaults to 5, or 20 with search)." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Get orchestration capabilities",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "delegate_task",
            "description": "Start one child agent with `task` and no parent conversation history. From a Topic Lead, C-Gear also attaches the user's messages behind this turn and the Topic constraints for the target project, so `task` can focus on the plan. Returns a taskId for task_status and task_cancel. Omit runtimeMode to inherit the parent run's mode.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "task": { "type": "string", "description": "The complete task prompt for the child agent." },
                    "title": { "type": "string", "description": "Short child thread title." },
                    "role": { "type": "string", "description": "Optional child role label. Defaults to the preset name." },
                    "presetId": { "type": "string", "description": "Saved Worker preset id or name from orchestrator_capabilities `workerPresets`. Fills unset model, interaction, isolation, and blind fields, adds its responsibility to the Worker's instructions, and caps runtimeMode. Explicit fields override it for this call. Local new Workers only." },
                    "clientRequestId": { "type": "string", "description": "Idempotency key for this parent run." },
                    "requestId": { "type": "string", "description": "Alias for clientRequestId." },
                    "providerInstanceId": { "type": "string", "description": "Optional provider instance id (e.g. pi, codex, antigravity)." },
                    "provider": { "type": "string", "description": "Alias for providerInstanceId." },
                    "model": { "type": "string", "description": "Model id advertised by orchestrator_capabilities." },
                    "thinking": { "type": "string", "description": "Thinking level supported by the chosen model." },
                    "reasoningEffort": { "type": "string", "description": "Reasoning effort for Codex models." },
                    "thought_level": { "type": "string", "description": "Thought level for Antigravity models." },
                    "runtimeMode": { "type": "string", "enum": ["approval-required", "auto-accept-edits", "auto", "full-access"], "description": "Omit to inherit the parent run's runtimeMode. Narrower modes pause for human approval; only set when the user asks for a supervised child." },
                    "interactionMode": { "type": "string", "enum": ["default", "plan"] },
                    "isolation": { "type": "string", "enum": ["shared", "worktree"] },
                    "wakePolicy": { "type": "string", "enum": ["on_complete", "settled_only", "silent"], "description": "Whether completing this task wakes the parent thread (default on_complete)." },
                    "environmentId": { "type": "string", "description": "Optional linked peer environment id or link id for cross-machine delegation." },
                    "linkId": { "type": "string", "description": "Alias for environmentId." },
                    "projectId": { "type": "string", "description": "Target project id (bound Topic project or remote peer project)." },
                    "targetThreadId": { "type": "string", "description": "Existing idle Worker thread id to reuse for a tracked follow-up DelegatedTask." },
                    "contextPolicy": { "type": "string", "enum": ["normal", "blind"], "description": "Set to `blind` for an independent reviewer with default-deny MCP isolation and fresh context." },
                    "acceptance": delegate_acceptance_schema(),
                    "reworkOfTaskId": { "type": "string", "description": "Prior task id in the same logical task chain. Inherits its acceptance policy, rework budget, and progress history (reuse `targetThreadId` where appropriate)." },
                    "reviewsTaskId": { "type": "string", "description": "With contextPolicy `blind`: review this task's checked result. The reviewer's submitted verdict becomes the task's acceptance decision." }
                },
                "required": ["task"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Delegate a child task",
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "task_status",
            "description": "Read one delegated task started by this run. Reading a finished result marks it delivered; it never accepts it. With an acceptance policy, `acceptance` holds the checked evidence and decision.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string" }
                },
                "required": ["taskId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Get delegated task status",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "tool_search",
            "description": "Find deferred orchestration tools by name or purpose within the response size budget. Searchable domains: Git (`cgear_git_status`, `cgear_git_diff`, `cgear_git_log`), read-only files (`cgear_file_read`, `cgear_file_search`), PR/CI (`watch_pull_request`, `unwatch_pull_request`, `ci_logs`, `ci_rerun`, `pull_request_*`), issues (`link_issue`, `unlink_issue`, `issue_read`, `issue_list`, `issue_create`, `issue_update`, `issue_comment`), browser preview (`preview_*`), secrets (`request_secret`), MCP config (`cgear_mcp_server_update`), threads/projects (`cgear_thread_*`, `cgear_project_*`, `cgear_pending_request_*`), `task_cancel`, `schedule_task`, and `html_preview`. Pass a targeted query to see a tool's full inputSchema; then invoke it with `tool_call`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "maxLength": 500, "description": "Optional case-insensitive name/description query." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Search deferred tools",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "tool_call",
            "description": "Invoke any orchestration tool by exact name (use `tool_search` first to get its schema). `arguments` defaults to `{}`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Exact tool name returned by tool_search." },
                    "arguments": { "type": "object", "description": "Arguments object for the target tool (defaults to {})." }
                },
                "required": ["name"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Call an orchestration tool",
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "task_cancel",
            "description": "Stop one delegated task by taskId, including running and queued turns in its child thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string" },
                    "reason": { "type": "string" }
                },
                "required": ["taskId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Cancel delegated task",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "cgear_task_wake_policy",
            "description": "Update the wake policy of an existing delegated task (`on_complete`, `settled_only`, or `silent`).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string" },
                    "wakePolicy": { "type": "string", "enum": ["on_complete", "settled_only", "silent"] }
                },
                "required": ["taskId", "wakePolicy"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Update delegated task wake policy",
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_task_dispose",
            "description": "Dispose a delegated task's completion notification and mark a result-available task as completed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string" }
                },
                "required": ["taskId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Dispose delegated task notification",
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_task_accept",
            "description": "Record your acceptance decision for a delegated task whose acceptance policy names the Lead. Name the result you checked: childRunId and the evidence revision from task_status `acceptance.evidence`. Accepting fails while evidence is still being checked, when anything in `acceptance.evidence.missing` remains, or when the run or revision is stale.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "taskId": { "type": "string" },
                    "childRunId": { "type": "string" },
                    "revision": { "type": "string", "description": "acceptance.evidence.revision; omit only when it is absent." },
                    "decision": { "type": "string", "enum": ["accepted", "changes_requested", "blocked"] },
                    "note": { "type": "string", "maxLength": 2000 }
                },
                "required": ["taskId", "childRunId", "decision"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Record delegated result acceptance",
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_thread_list",
            "description": "List threads in the current project, newest first.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "projectId": { "type": "string" },
                    "includeArchived": { "type": "boolean" },
                    "limit": { "type": "integer", "minimum": 0 }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "List threads",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_thread_read",
            "description": "Read one thread with its runs, items, pending requests, and delegated tasks.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "limit": { "type": "integer", "minimum": 0 }
                },
                "required": ["threadId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Read a thread",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        thread_import::definition(),
        json!({
            "name": "cgear_thread_send",
            "description": "Send a message to another thread. mode auto queues when the target is running; queue always queues; steer steers an active run; restart interrupts then sends.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "text": { "type": "string" },
                    "mode": { "type": "string", "enum": ["auto", "queue", "steer", "restart"] },
                    "freshContext": { "type": "boolean", "description": "Start a fresh provider session without resuming prior native thread context." }
                },
                "required": ["threadId", "text"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Send to a thread",
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "cgear_thread_interrupt",
            "description": "Interrupt a thread's running turn. No runId targets the active run.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "runId": { "type": "string" },
                    "reason": { "type": "string" }
                },
                "required": ["threadId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Interrupt a thread",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "cgear_pending_request_list",
            "description": "List pending runtime requests (questions or approvals) on a child thread or across all child threads of the current parent thread.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string", "description": "Optional child thread ID. Omit to list pending requests across all child threads." }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "List child pending requests",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "cgear_pending_request_respond",
            "description": "Answer a pending runtime request (question or approval) on a child thread using decision, answers, and optional feedback.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "requestId": { "type": "string", "description": "Pending runtime request ID." },
                    "threadId": { "type": "string", "description": "Optional child thread ID (inferred from requestId if omitted)." },
                    "decision": { "type": "string", "enum": ["accept", "acceptForSession", "acceptAlways", "decline", "cancel"] },
                    "answers": { "type": "object", "description": "Structured answers keyed by question ID for user-input questions." },
                    "feedback": { "type": "string", "description": "Optional explanation or feedback accompanying the response." }
                },
                "required": ["requestId"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Respond to child pending request",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "pull_request_create",
            "description": "Create a GitHub or Forgejo pull request for the current thread's workspace branch and automatically link it.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": { "type": "string", "description": "Pull request title." },
                    "body": { "type": "string", "description": "Pull request body/description." },
                    "base": { "type": "string", "description": "Target base branch (defaults to repository default branch)." },
                    "head": { "type": "string", "description": "Source head branch (defaults to current branch)." },
                    "draft": { "type": "boolean", "description": "Create as a draft pull request." },
                    "threadId": { "type": "string", "description": "Optional target thread ID (defaults to current thread)." }
                },
                "required": ["title"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Create a pull request",
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "pull_request_read",
            "description": "Read PR state, check counts, and optionally body, check runs, review threads, comments, or diff. Updates stored snapshot if linked.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "repository": { "type": "string" },
                    "number": { "type": "integer", "minimum": 1 },
                    "host": { "type": "string" },
                    "include": {
                        "type": "array",
                        "items": { "type": "string", "enum": ["body", "checks", "threads", "comments", "diff"] }
                    },
                    "projectId": { "type": "string" },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Read pull request",
                "readOnlyHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "link_pull_request",
            "description": "Link a PR to this thread so C-Gear tracks its status. For several PRs, use link_pull_requests.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "url": { "type": "string" },
                    "repository": { "type": "string" },
                    "number": { "type": "integer", "minimum": 1 },
                    "host": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Link pull request to thread",
                "destructiveHint": false
            }
        }),
        json!({
            "name": "link_pull_requests",
            "description": "Link several PR URLs to a thread. Non-PR URLs are returned in invalidUrls.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "urls": { "type": "array", "items": { "type": "string" }, "minItems": 1 }
                },
                "required": ["urls"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Link pull requests to thread",
                "destructiveHint": false
            }
        }),
        json!({
            "name": "unlink_pull_request",
            "description": "Remove a PR link from this thread. Tombstones stack links as stack-dismissed.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "url": { "type": "string" },
                    "repository": { "type": "string" },
                    "number": { "type": "integer", "minimum": 1 },
                    "host": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Unlink pull request from thread",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "unlink_pull_requests",
            "description": "Unlink a thread's PRs whose last known state is in states. PRs with no snapshot stay linked.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "states": {
                        "type": "array",
                        "items": { "type": "string", "enum": ["open", "closed", "merged"] },
                        "minItems": 1
                    }
                },
                "required": ["states"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Unlink pull requests by state",
                "destructiveHint": true
            }
        }),
        json!({
            "name": "list_thread_pull_requests",
            "description": "List PRs linked to a thread with last known state and watching flag.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "threadId": { "type": "string" },
                    "states": {
                        "type": "array",
                        "items": { "type": "string", "enum": ["open", "closed", "merged"] }
                    }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "List thread pull requests",
                "readOnlyHint": true
            }
        }),
        json!({
            "name": "ci_logs",
            "description": "Fetch CI check or workflow run logs (GitHub Actions / Forgejo Actions) for a PR or branch.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "number": { "type": "integer", "minimum": 1, "description": "Optional PR number (default: branch PR)." },
                    "repository": { "type": "string", "description": "Optional repository selector." },
                    "runId": { "type": "string", "description": "Optional CI run/job ID (auto-detects latest failing run if omitted)." },
                    "check": { "type": "string", "description": "Optional check name filter." },
                    "checkName": { "type": "string", "description": "Alias for check." },
                    "tailLines": { "type": "integer", "minimum": 1, "maximum": 2000, "description": "Tail line limit (default 200 when number is supplied)." },
                    "maxBytes": { "type": "integer", "minimum": 1024, "maximum": 524288 },
                    "projectId": { "type": "string" },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Fetch CI logs",
                "readOnlyHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "ci_rerun",
            "description": "Rerun a failed or specified CI workflow run (GitHub Actions / Forgejo Actions) for a PR or branch.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "number": { "type": "integer", "minimum": 1, "description": "Optional PR number (default: branch PR)." },
                    "repository": { "type": "string", "description": "Optional repository selector." },
                    "runId": { "type": "string", "description": "Optional CI run ID (auto-detects latest failing run on GitHub if omitted)." },
                    "check": { "type": "string", "description": "Optional check name filter." },
                    "failedOnly": { "type": "boolean", "description": "Only rerun failed jobs (default true)." },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Rerun CI checks",
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "watch_pull_request",
            "description": "Watch an open PR for this thread, linking it if needed. Persists across restarts and wakes on failed checks, passed checks, new comments or reviews, conflicts, and merge or close.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "repository": { "type": "string" },
                    "number": { "type": "integer", "minimum": 1 },
                    "host": { "type": "string" },
                    "until": { "type": "string", "enum": ["checks", "merged"] },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Watch pull request",
                "destructiveHint": false,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "unwatch_pull_request",
            "description": "Stop watching a PR for this thread. The PR stays linked.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "repository": { "type": "string" },
                    "number": { "type": "integer", "minimum": 1 },
                    "host": { "type": "string" },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Stop watching pull request",
                "destructiveHint": false
            }
        }),
    ];
    let insert_at = defs
        .iter()
        .position(|t| t.get("name").and_then(Value::as_str) == Some("pull_request_create"))
        .unwrap_or(defs.len());
    let mut extras = scheduler_tools::definitions();
    extras.extend(orchestration_tools::definitions());
    extras.extend(workspace_tools::definitions());
    extras.extend(launch_tools::definitions());
    defs.splice(insert_at..insert_at, extras);
    let pr_insert = defs
        .iter()
        .position(|t| t.get("name").and_then(Value::as_str) == Some("link_pull_request"))
        .unwrap_or(defs.len());
    defs.splice(pr_insert..pr_insert, pr_tools::definitions());
    let org_insert = defs
        .iter()
        .position(|t| t.get("name").and_then(Value::as_str) == Some("cgear_thread_update"))
        .map_or(defs.len(), |i| i + 1);
    defs.splice(org_insert..org_insert, organize_tools::definitions());
    defs.extend(secret_tools::definitions());
    defs.extend(mcp_server_tools::definitions());
    defs.extend(issue_tools::definitions());
    defs.extend(preview_tools::definitions());
    defs.extend(attachment_tools::definitions());
    defs.extend(html_tools::definitions());
    defs.extend(arena::definitions());
    defs.extend(topic_tools::definitions());
    defs.extend(git_tools::definitions());
    defs.extend(file_tools::definitions());
    defs
}

/// MCP `tools/list` catalog: only the five eager tools by default.
pub fn tool_definitions() -> Vec<Value> {
    definitions_for(EAGER_TOOL_NAMES)
}

/// Deferred tools discovered through `tool_search`.
fn deferred_tool_definitions() -> Vec<Value> {
    definitions_for(DEFERRED_TOOL_NAMES)
}

fn definitions_for(names: &[&str]) -> Vec<Value> {
    all_tool_definitions()
        .into_iter()
        .filter(|tool| {
            tool.get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| names.contains(&name))
        })
        .collect()
}

fn tool_input_schema(name: &str) -> Option<Value> {
    all_tool_definitions()
        .into_iter()
        .find(|tool| tool.get("name").and_then(Value::as_str) == Some(name))
        .and_then(|tool| tool.get("inputSchema").cloned())
}

/// Antigravity requires a display-only `toolSummary` on every MCP call and models copy it into
/// proxied arguments, where strict argument checks would reject it.
fn without_undeclared_tool_summary(
    mut args: serde_json::Map<String, Value>,
    input_schema: Option<&Value>,
) -> Value {
    if args.contains_key("toolSummary") {
        let declared = input_schema
            .and_then(|schema| schema.get("properties"))
            .and_then(Value::as_object)
            .is_some_and(|props| props.contains_key("toolSummary"));
        if !declared {
            args.remove("toolSummary");
        }
    }
    Value::Object(args)
}

fn resolve_tool_call(args: &Value) -> Result<(String, Value), McpToolError> {
    let raw_name = required_str(args, &["name"])?;
    let name = raw_name.trim();
    let Some(spec) = find_tool_spec(name) else {
        return Err(McpToolError::new(
            "unknown_tool",
            format!("Unknown tool: {name}"),
        ));
    };
    if spec.is_meta {
        return Err(McpToolError::invalid(format!(
            "Cannot invoke `{name}` via tool_call."
        )));
    }
    let schema = tool_input_schema(name);
    let forwarded = match arg_value(args, &["arguments"]) {
        None => json!({}),
        Some(Value::Object(map)) => {
            without_undeclared_tool_summary(map.clone(), schema.as_ref())
        }
        Some(_) => {
            return Err(McpToolError::invalid(
                "Argument `arguments` must be a JSON object.",
            ));
        }
    };
    Ok((name.to_owned(), forwarded))
}

fn search_terms(query: &str) -> Vec<String> {
    query
        .to_lowercase()
        .split(|c: char| !(c.is_alphanumeric() || c == '_'))
        .filter(|term| !term.is_empty())
        .map(str::to_owned)
        .collect()
}

fn tool_search_score(tool: &Value, spec: &ToolSpec, terms: &[String]) -> i32 {
    let name = tool
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_lowercase();
    let description = tool
        .get("description")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_lowercase();
    let mut score = 0;
    for term in terms {
        if term == &name {
            score += 100;
        } else if name.contains(term.as_str()) {
            score += 3;
        } else if spec.search_aliases.contains(&term.as_str()) {
            score += 2;
        } else if description.contains(term.as_str()) {
            score += 1;
        }
    }
    score
}

fn utf8_json_bytes(value: &Value) -> usize {
    serde_json::to_vec(value).map_or(usize::MAX, |bytes| bytes.len())
}

fn apply_tool_search_budget(found: Vec<Value>) -> Vec<Value> {
    let mut results: Vec<Value> = Vec::new();
    for tool in found.into_iter().take(MAX_TOOL_SEARCH_RESULTS) {
        let name = tool.get("name").cloned().unwrap_or_else(|| json!(""));
        let description = tool
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let mut with_schema = serde_json::Map::new();
        with_schema.insert("name".to_owned(), name.clone());
        with_schema.insert("description".to_owned(), json!(description));
        if let Some(schema) = tool.get("inputSchema") {
            with_schema.insert("inputSchema".to_owned(), schema.clone());
        }
        if let Some(annotations) = tool.get("annotations") {
            with_schema.insert("annotations".to_owned(), annotations.clone());
        }
        results.push(Value::Object(with_schema));
        if utf8_json_bytes(&json!({ "tools": &results })) <= MAX_PROXY_SCHEMA_BYTES {
            continue;
        }
        results.pop();

        results.push(json!({
            "name": name,
            "description": description,
        }));
        if utf8_json_bytes(&json!({ "tools": &results })) <= MAX_PROXY_SCHEMA_BYTES {
            continue;
        }
        results.pop();

        if results.is_empty() {
            let prefix: String = description.chars().take(200).collect();
            results.push(json!({
                "name": name,
                "description": format!("{prefix} (Truncated: exceeds response budget.)"),
            }));
        }
        break;
    }
    results
}

fn json_response(status: StatusCode, payload: &Value, extra_headers: &[(&str, &str)]) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    for (name, value) in extra_headers {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(value),
        ) {
            headers.insert(name, value);
        }
    }
    (status, headers, payload.to_string()).into_response()
}

fn rpc_result(id: Value, result: Value) -> Response {
    json_response(
        StatusCode::OK,
        &json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        &[],
    )
}

fn rpc_error(id: Value, code: i64, message: impl Into<String>) -> Response {
    json_response(
        StatusCode::OK,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message.into() }
        }),
        &[],
    )
}

fn mcp_unauthorized() -> Response {
    let payload = json!({
        "error": "invalid_mcp_credential",
        "message": "A valid cgear MCP credential is required."
    });
    json_response(
        StatusCode::UNAUTHORIZED,
        &payload,
        &[("www-authenticate", "Bearer")],
    )
}

fn mcp_accepted() -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    (StatusCode::ACCEPTED, headers).into_response()
}

/// Axum handler for `POST /mcp`.
pub async fn handle_mcp(state: &AppState, headers: &HeaderMap, body: &str) -> Response {
    if headers.contains_key("origin") {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({
                "error": "forbidden_origin",
                "message": "Browser Origin headers are not allowed on /mcp."
            }),
            &[],
        );
    }

    let token = match extract_bearer_token(headers) {
        Some(token) => token,
        None => return mcp_unauthorized(),
    };
    let Some(scope) = state.mcp_registry.resolve(&token) else {
        return mcp_unauthorized();
    };

    let request: Value = match serde_json::from_str(body) {
        Ok(value) => value,
        Err(err) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({
                    "jsonrpc": "2.0",
                    "id": Value::Null,
                    "error": { "code": -32700, "message": format!("Parse error: {err}") }
                }),
                &[],
            );
        }
    };

    let id = request.get("id").cloned();
    let method = request.get("method").and_then(Value::as_str);

    // JSON-RPC notification (no `id`): acknowledge without a response body.
    if id.is_none() {
        return mcp_accepted();
    }
    let id = id.unwrap_or(Value::Null);
    let Some(method) = method else {
        return rpc_error(id, -32600, "Invalid Request: missing method.");
    };

    match method {
        "initialize" => {
            let requested = request
                .pointer("/params/protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or(MCP_PROTOCOL_VERSION);
            let protocol_version = if SUPPORTED_PROTOCOL_VERSIONS.contains(&requested) {
                requested
            } else {
                MCP_PROTOCOL_VERSION
            };
            rpc_result(
                id,
                json!({
                    "protocolVersion": protocol_version,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": {
                        "name": "cgear-orchestrator",
                        "version": env!("CARGO_PKG_VERSION")
                    },
                    "instructions": "Orchestrator MCP endpoint for c-gear. Use orchestrator_capabilities before delegate_task."
                }),
            )
        }
        "ping" => rpc_result(id, json!({})),
        "tools/list" => {
            let exposure = parse_tool_exposure_mode(headers);
            let service = OrchestratorMcpService::new(
                state.orchestrator.clone(),
                state.registry.clone(),
                scope,
            )
            .with_http_client(state.http_client.clone())
            .with_peer_attention(state.peer_attention.clone())
            .with_pr_watcher(state.pr_watcher.clone())
            .with_handoff_runtime(state.workspace_gates.clone(), state.pty_manager.clone())
            .with_secret_requests(state.secret_requests.clone())
            .with_preview_browser(
                state.preview_browser.clone(),
                state.attachment_store.clone(),
            )
            .with_projects_root(state.projects_root());
            rpc_result(id, json!({ "tools": service.list_tools_for_mode(exposure) }))
        }
        "tools/call" => {
            let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return rpc_error(id, -32602, "Invalid params: missing tool name.");
            };
            if find_tool_spec(name).is_none() {
                return rpc_error(id, -32602, format!("Unknown tool: {name}"));
            }
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            let service = OrchestratorMcpService::new(
                state.orchestrator.clone(),
                state.registry.clone(),
                scope,
            )
            .with_http_client(state.http_client.clone())
            .with_peer_attention(state.peer_attention.clone())
            .with_pr_watcher(state.pr_watcher.clone())
            .with_handoff_runtime(state.workspace_gates.clone(), state.pty_manager.clone())
            .with_secret_requests(state.secret_requests.clone())
            .with_preview_browser(
                state.preview_browser.clone(),
                state.attachment_store.clone(),
            )
            .with_projects_root(state.projects_root())
            .with_internal_paths(crate::workspace_api::ServerInternalPaths::from_state(state));
            let result = service.call_tool(name, &args).await;
            match result {
                Ok(value) => rpc_result(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": value.to_string() }],
                        "structuredContent": value,
                        "isError": false
                    }),
                ),
                Err(err) => rpc_result(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": err.message }],
                        "structuredContent": {
                            "error": { "code": err.code, "message": err.message }
                        },
                        "isError": true
                    }),
                ),
            }
        }
        other => rpc_error(id, -32601, format!("Method not found: {other}")),
    }
}


/// `delegate_task.acceptance`, kept out of the tool list's `json!` call for its recursion limit.
fn delegate_acceptance_schema() -> Value {
    json!({
        "type": "object",
        "description": "Optional. Makes acceptance a separate decision from delivery: the Worker must submit evidence, the server checks it against the result's checkpoint, and only `acceptor` can accept with cgear_task_accept. Omit for informational tasks.",
        "properties": {
            "resultSchema": { "type": "object", "description": "JSON Schema the Worker's `result` must match (shape only)." },
            "requiredArtifacts": { "type": "array", "items": { "type": "string" }, "description": "Workspace-relative paths that must exist in the result." },
            "criteria": { "type": "array", "items": { "type": "string" }, "description": "Requirements the acceptor checks, in your own words." },
            "fromRequest": {
                "type": "array",
                "description": "Topic Leads: requirements this task must meet, quoted word for word from the user's request or later messages to you. The server rejects a quote it cannot find and records which message each came from. When the request has a labeled requirements section (such as `Done:` or `Acceptance criteria:`, or a `- [ ]` checklist), cite at least one of its lines or pass `waive`.",
                "items": {
                    "type": "object",
                    "properties": { "quote": { "type": "string" } },
                    "required": ["quote"],
                    "additionalProperties": false
                }
            },
            "waive": {
                "type": "object",
                "description": "Why this task covers none of the request's labeled requirements, such as an investigation that precedes the work. The user sees the reason next to the waived lines.",
                "properties": { "reason": { "type": "string" } },
                "required": ["reason"],
                "additionalProperties": false
            },
            "maxReworkAttempts": {
                "type": "integer",
                "minimum": 0,
                "maximum": 100,
                "description": "Optional cap on rework attempts allowed for this logical task chain (excluding the initial attempt). Defaults from the Topic's max_auto_turns_per_human_turn limit when omitted."
            },
            "reworkOfTaskId": {
                "type": "string",
                "description": "Links this follow-up into an existing logical task's rework chain so its rework budget and no-progress history are inherited rather than reset."
            },
            "acceptor": { "type": "string", "enum": ["lead", "user", "reviewer"], "description": "Who decides (default lead). `reviewer` means a later blind task started with reviewsTaskId." }
        },
        "additionalProperties": false
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn tool_specs_match_constants_and_definitions() {
        let defs = all_tool_definitions();
        let def_names: Vec<&str> = defs
            .iter()
            .map(|t| t["name"].as_str().expect("tool name"))
            .collect();
        let spec_names: Vec<&str> = TOOL_SPECS.iter().map(|s| s.name).collect();
        assert_eq!(spec_names, TOOL_NAMES, "TOOL_SPECS must match TOOL_NAMES");
        assert_eq!(
            def_names, TOOL_NAMES,
            "all_tool_definitions must match TOOL_NAMES"
        );
        let unique: BTreeSet<&str> = spec_names.iter().copied().collect();
        assert_eq!(unique.len(), spec_names.len(), "duplicate tool names");

        let eager_from_specs: Vec<&str> = TOOL_SPECS
            .iter()
            .filter(|s| s.exposure == ToolExposure::Eager)
            .map(|s| s.name)
            .collect();
        let deferred_from_specs: Vec<&str> = TOOL_SPECS
            .iter()
            .filter(|s| s.exposure == ToolExposure::Deferred)
            .map(|s| s.name)
            .collect();
        assert_eq!(eager_from_specs, EAGER_TOOL_NAMES);
        assert_eq!(deferred_from_specs, DEFERRED_TOOL_NAMES);
        for tool in &defs {
            assert!(
                tool["description"].as_str().is_some_and(|d| !d.is_empty()),
                "missing description: {tool}"
            );
            assert!(
                tool["inputSchema"].is_object(),
                "missing inputSchema: {tool}"
            );
        }
    }

    #[test]
    fn tool_search_budget_caps_count_and_bytes() {
        let big_desc = "x".repeat(900);
        let many: Vec<Value> = (0..15)
            .map(|i| {
                json!({
                    "name": format!("tool_{i}"),
                    "description": big_desc,
                    "inputSchema": {
                        "type": "object",
                        "properties": {
                            "payload": { "type": "string", "description": "y".repeat(600) }
                        }
                    }
                })
            })
            .collect();
        let budgeted = apply_tool_search_budget(many);
        assert!(budgeted.len() <= MAX_TOOL_SEARCH_RESULTS);
        assert!(
            utf8_json_bytes(&json!({ "tools": &budgeted })) <= MAX_PROXY_SCHEMA_BYTES,
            "budgeted search exceeded {MAX_PROXY_SCHEMA_BYTES} bytes"
        );
        assert!(
            budgeted.iter().any(|t| t.get("inputSchema").is_none()),
            "expected trailing entries to shed inputSchema under budget"
        );

        let huge_single = vec![json!({
            "name": "huge_tool",
            "description": "z".repeat(9_000),
            "inputSchema": { "type": "object" }
        })];
        let single = apply_tool_search_budget(huge_single);
        assert_eq!(single.len(), 1);
        assert!(single[0].get("inputSchema").is_none());
        let desc = single[0]["description"].as_str().expect("description");
        assert!(desc.ends_with("(Truncated: exceeds response budget.)"));
        assert!(desc.chars().count() < 260);
    }

    #[test]
    fn deferred_catalog_schema_bytes_report() {
        let deferred = deferred_tool_definitions();
        let bytes = utf8_json_bytes(&json!({ "tools": deferred }));
        // Informational sanity bound: ensures the deferred catalog stays reasonably sized.
        assert!(bytes > 0 && bytes < 81_920, "unexpected deferred size: {bytes}");
    }

    #[tokio::test]
    async fn topic_lead_side_chat_cannot_see_topic_lead_or_worker_via_mcp() {
        let db = cgear_core::Database::open_in_memory().expect("in-memory db");
        let orch = Orchestrator::new(db, cgear_core::OrchestratorConfig::default());
        let tmp_root =
            std::env::temp_dir().join(format!("cgear-mcp-side-chat-{}", uuid::Uuid::new_v4()));
        let repo_dir = tmp_root.join("repo");
        std::fs::create_dir_all(&repo_dir).expect("create temp repo dir");
        orch.set_topic_cwd_root(tmp_root.join("topic-cwd"));

        let project_id = cgear_contracts::ProjectId::new("proj_mcp_side_chat");
        let proj_receipt = orch
            .dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: project_id.clone(),
                title: "Repo".to_owned(),
                workspace_root: repo_dir.to_str().unwrap().to_owned(),
                default_model_selection: None,
            })
            .await
            .expect("create project");
        assert_eq!(proj_receipt.status, CommandReceiptStatus::Accepted);

        let model = ModelSelection {
            instance_id: ProviderInstanceId::new("pi"),
            model: "test-model".to_owned(),
            options: Vec::new(),
        };
        let topic_id = cgear_contracts::TopicId::new("topic_mcp_side_chat");
        let lead_id = ThreadId::new("thread_mcp_lead");
        let topic_receipt = orch
            .dispatch(OrchestrationCommand::TopicCreate {
                command_id: CommandId::generate(),
                topic_id,
                slug: "mcp-side-chat".to_owned(),
                title: "MCP Side Chat".to_owned(),
                brief_md: "Brief".to_owned(),
                lead_thread_id: lead_id.clone(),
                provider_instance_id: ProviderInstanceId::new("pi"),
                model_selection: model.clone(),
                lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
                strict_enforcement: false,
                worker_runtime_ceiling: None,
                max_auto_turns_per_human_turn: None,
                projects: vec![cgear_contracts::TopicProjectLinkInput {
                    project_id: project_id.clone(),
                    is_primary: true,
                    note: "Primary".to_owned(),
                }],
            })
            .await
            .expect("create topic");
        assert_eq!(topic_receipt.status, CommandReceiptStatus::Accepted);

        let side_chat_id = ThreadId::new("thread_mcp_lead_side_chat");
        let fork_receipt = orch
            .dispatch(OrchestrationCommand::ThreadFork {
                command_id: CommandId::generate(),
                source_thread_id: lead_id.clone(),
                new_thread_id: side_chat_id.clone(),
                up_to_run_id: None,
                title: Some("Side chat".to_owned()),
                workspace_mode: None,
                workspace_backend: None,
                side_chat: true,
            })
            .await
            .expect("fork side chat");
        assert_eq!(fork_receipt.status, CommandReceiptStatus::Accepted);

        let lead_run_id = RunId::generate();
        let lead_msg = orch
            .dispatch(OrchestrationCommand::RunSendMessage {
                command_id: CommandId::generate(),
                thread_id: lead_id.clone(),
                run_id: lead_run_id.clone(),
                text: "Lead task".to_owned(),
                attachments: Vec::new(),
                created_by: Actor::User,
                creation_source: CreationSource::Client,
                model_selection: None,
                sender_thread_id: None,
                queue_if_running: false,
                restart_active: false,
                fresh_context: false,
                output_schema: None,
            })
            .await
            .expect("lead message");
        assert_eq!(lead_msg.status, CommandReceiptStatus::Accepted);

        let worker_id = ThreadId::new("thread_mcp_worker");
        let worker_receipt = orch
            .dispatch(OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: DelegatedTaskId::generate(),
                parent_thread_id: lead_id.clone(),
                parent_run_id: lead_run_id.clone(),
                child_thread_id: worker_id.clone(),
                child_run_id: RunId::generate(),
                title: "Worker".to_owned(),
                task: "Do work".to_owned(),
                role: None,
                model_selection: model.clone(),
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: None,
                workspace_backend: None,
                wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
                target_project_id: Some(project_id.clone()),
                target_thread_id: None,
                context_policy: None,
                preset: None,
                acceptance: None,
                reviews_task_id: None,
                from_snapshot: None,
            })
            .await
            .expect("create worker");
        assert_eq!(worker_receipt.status, CommandReceiptStatus::Accepted);

        let sibling_worker_id = ThreadId::new("thread_mcp_sibling_worker");
        let sibling_receipt = orch
            .dispatch(OrchestrationCommand::DelegatedTaskCreate {
                command_id: CommandId::generate(),
                task_id: DelegatedTaskId::generate(),
                parent_thread_id: lead_id.clone(),
                parent_run_id: lead_run_id.clone(),
                child_thread_id: sibling_worker_id.clone(),
                child_run_id: RunId::generate(),
                title: "Sibling Worker".to_owned(),
                task: "Compare".to_owned(),
                role: None,
                model_selection: model.clone(),
                runtime_mode: RuntimeMode::ApprovalRequired,
                interaction_mode: InteractionMode::Default,
                client_request_id: None,
                isolation: None,
                workspace_backend: None,
                wake_policy: cgear_contracts::DelegatedWakePolicy::OnComplete,
                target_project_id: Some(project_id.clone()),
                target_thread_id: None,
                context_policy: None,
                preset: None,
                acceptance: None,
                reviews_task_id: None,
                from_snapshot: None,
            })
            .await
            .expect("create sibling worker");
        assert_eq!(sibling_receipt.status, CommandReceiptStatus::Accepted);

        let lead_shell = orch.get_thread_shell(&lead_id).unwrap().expect("lead shell");
        let side_shell = orch
            .get_thread_shell(&side_chat_id)
            .unwrap()
            .expect("side shell");
        let worker_shell = orch
            .get_thread_shell(&worker_id)
            .unwrap()
            .expect("worker shell");
        let sibling_shell = orch
            .get_thread_shell(&sibling_worker_id)
            .unwrap()
            .expect("sibling worker shell");

        let side_service = OrchestratorMcpService::new(
            orch.clone(),
            ProviderRegistry::default(),
            McpRunScope {
                parent_thread_id: side_chat_id.clone(),
                parent_run_id: RunId::generate(),
                session_epoch: 1,
                effective_runtime_mode: RuntimeMode::ApprovalRequired,
                active: true,
            },
        );
        let worker_service = OrchestratorMcpService::new(
            orch.clone(),
            ProviderRegistry::default(),
            McpRunScope {
                parent_thread_id: worker_id.clone(),
                parent_run_id: RunId::generate(),
                session_epoch: 1,
                effective_runtime_mode: RuntimeMode::ApprovalRequired,
                active: true,
            },
        );

        {
            let db = orch.db().lock().unwrap();
            let conn = db.connection();
            assert!(
                !side_service
                    .is_thread_visible_to_caller(conn, &side_shell, &lead_shell)
                    .expect("visibility check"),
                "lead side chat must not see Topic Lead via same-Topic Worker rule"
            );
            assert!(
                !side_service
                    .is_thread_visible_to_caller(conn, &side_shell, &worker_shell)
                    .expect("visibility check"),
                "lead side chat must not see Topic Worker via same-Topic Worker rule"
            );
            assert!(
                side_service
                    .is_thread_visible_to_caller(conn, &side_shell, &side_shell)
                    .expect("visibility check"),
                "side chat should still see itself"
            );
            assert!(
                worker_service
                    .is_thread_visible_to_caller(conn, &worker_shell, &sibling_shell)
                    .expect("visibility check"),
                "real Topic Worker must still see same-Topic same-project sibling Worker"
            );
        }

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[tokio::test]
    async fn standalone_project_free_thread_is_isolated_and_normal_role() {
        let tmp_root = std::env::temp_dir().join(format!(
            "cgear-mcp-standalone-{}",
            uuid::Uuid::new_v4()
        ));
        let repo_dir = tmp_root.join("repo");
        std::fs::create_dir_all(&repo_dir).expect("create repo");
        let db = cgear_core::Database::open_in_memory().expect("open db");
        let orch = Orchestrator::new(db, cgear_core::OrchestratorConfig::default());
        orch.set_topic_cwd_root(tmp_root.join("topic-cwd"));

        let project_id = ProjectId::new("proj_regular");
        orch.dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "Regular".to_owned(),
            workspace_root: repo_dir.to_string_lossy().into_owned(),
            default_model_selection: None,
        })
        .await
        .expect("create project");

        let model = ModelSelection {
            instance_id: ProviderInstanceId::new("pi"),
            model: "fake-model".to_owned(),
            options: Vec::new(),
        };
        let make_standalone = |title: &str| {
            let tid = ThreadId::generate();
            (
                tid.clone(),
                OrchestrationCommand::ThreadCreate {
                    command_id: CommandId::generate(),
                    thread_id: tid,
                    project_id: None,
                    title: title.to_owned(),
                    model_selection: model.clone(),
                    runtime_mode: RuntimeMode::ApprovalRequired,
                    interaction_mode: InteractionMode::Default,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                    initial_text: None,
                    worktree_base_ref: None,
                    worktree_branch: None,
                    worktree_pull_request: None,
                    worktree_repositories: Vec::new(),
                    workspace_mode: None,
                    workspace_backend: None,
                    link_origin: None,
                    output_schema: None,
                },
            )
        };

        let (s1_id, s1_cmd) = make_standalone("Standalone 1");
        let (s2_id, s2_cmd) = make_standalone("Standalone 2");
        orch.dispatch(s1_cmd).await.expect("create s1");
        orch.dispatch(s2_cmd).await.expect("create s2");

        let proj_thread_id = ThreadId::generate();
        orch.dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: proj_thread_id.clone(),
            project_id: Some(project_id.clone()),
            title: "Project thread".to_owned(),
            model_selection: model.clone(),
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            initial_text: None,
            worktree_base_ref: None,
            worktree_branch: None,
            worktree_pull_request: None,
            worktree_repositories: Vec::new(),
            workspace_mode: Some(WorkspaceMode::Shared),
            workspace_backend: None,
            link_origin: None,
            output_schema: None,
        })
        .await
        .expect("create project thread");

        let lead_id = ThreadId::generate();
        orch.dispatch(OrchestrationCommand::TopicCreate {
            command_id: CommandId::generate(),
            topic_id: cgear_contracts::TopicId::generate(),
            slug: "unbound-topic".to_owned(),
            title: "Unbound Topic".to_owned(),
            brief_md: String::new(),
            lead_thread_id: lead_id.clone(),
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: model.clone(),
            lead_mode: cgear_contracts::TopicLeadMode::ReadOnly,
            strict_enforcement: false,
            worker_runtime_ceiling: Some(RuntimeMode::ApprovalRequired),
            max_auto_turns_per_human_turn: None,
            projects: vec![cgear_contracts::TopicProjectLinkInput {
                project_id: project_id.clone(),
                is_primary: true,
                note: "Primary".to_owned(),
            }],
        })
        .await
        .expect("create topic");

        let s1_shell = orch.get_thread_shell(&s1_id).unwrap().unwrap();
        let s2_shell = orch.get_thread_shell(&s2_id).unwrap().unwrap();
        let lead_shell = orch.get_thread_shell(&lead_id).unwrap().unwrap();
        let proj_shell = orch.get_thread_shell(&proj_thread_id).unwrap().unwrap();

        let s1_service = OrchestratorMcpService::new(
            orch.clone(),
            ProviderRegistry::default(),
            McpRunScope {
                parent_thread_id: s1_id.clone(),
                parent_run_id: RunId::generate(),
                session_epoch: 1,
                effective_runtime_mode: RuntimeMode::ApprovalRequired,
                active: true,
            },
        );

        let access = s1_service.resolve_tool_access().expect("resolve access");
        assert!(
            matches!(access.role, ThreadToolRole::Normal),
            "standalone project-free thread must have Normal role, got {:?}",
            access.role
        );

        {
            let db = orch.db().lock().unwrap();
            let conn = db.connection();
            assert!(
                s1_service
                    .is_thread_visible_to_caller(conn, &s1_shell, &s1_shell)
                    .expect("self visibility")
            );
            assert!(
                !s1_service
                    .is_thread_visible_to_caller(conn, &s1_shell, &s2_shell)
                    .expect("other standalone visibility"),
                "standalone thread must NOT see another project-free standalone thread"
            );
            assert!(
                !s1_service
                    .is_thread_visible_to_caller(conn, &s1_shell, &lead_shell)
                    .expect("lead visibility"),
                "standalone thread must NOT see a Topic Lead"
            );
            assert!(
                !s1_service
                    .is_thread_visible_to_caller(conn, &s1_shell, &proj_shell)
                    .expect("project thread visibility"),
                "standalone thread must NOT see a project thread"
            );
        }

        let listed = s1_service.thread_list(&json!({})).expect("thread list");
        assert_eq!(listed["projectId"], Value::Null);
        let threads = listed["threads"].as_array().expect("threads array");
        assert_eq!(threads.len(), 1);
        assert_eq!(threads[0]["id"], s1_id.as_str());

        let read_other = s1_service
            .thread_read(&json!({ "threadId": s2_id.as_str() }))
            .await;
        assert!(read_other.is_err(), "reading another standalone thread must be forbidden");

        let read_lead = s1_service
            .thread_read(&json!({ "threadId": lead_id.as_str() }))
            .await;
        assert!(read_lead.is_err(), "reading a Topic Lead must be forbidden");

        let _ = std::fs::remove_dir_all(&tmp_root);
    }
}

#[path = "thread_import.rs"]
mod thread_import;

#[path = "mcp/scheduler_tools.rs"]
mod scheduler_tools;

#[path = "mcp/orchestration_tools.rs"]
mod orchestration_tools;

#[path = "mcp/workspace_tools.rs"]
mod workspace_tools;

#[path = "mcp/launch_tools.rs"]
mod launch_tools;

#[path = "mcp/pr_tools.rs"]
mod pr_tools;

#[path = "mcp/issue_tools.rs"]
mod issue_tools;

#[path = "mcp/preview_tools.rs"]
mod preview_tools;

#[path = "mcp/attachment_tools.rs"]
mod attachment_tools;

#[path = "mcp/html_tools.rs"]
mod html_tools;

#[path = "mcp/organize_tools.rs"]
mod organize_tools;

#[path = "mcp/secret_tools.rs"]
mod secret_tools;

#[path = "mcp/mcp_server_tools.rs"]
mod mcp_server_tools;

#[path = "mcp/arena.rs"]
mod arena;

#[path = "mcp/topic_tools.rs"]
mod topic_tools;

#[path = "mcp/git_tools.rs"]
mod git_tools;

#[path = "mcp/file_tools.rs"]
mod file_tools;
