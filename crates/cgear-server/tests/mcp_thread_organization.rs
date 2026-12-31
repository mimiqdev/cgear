use std::sync::Arc;

use cgear_contracts::{
    Actor, CommandId, CreationSource, INDEFINITE_SNOOZE_UNTIL, InteractionMode, ModelSelection,
    OrchestrationCommand, ProjectId, ProviderInstanceId, RunId, RuntimeMode, ThreadId,
    WorkspaceMode,
};
use cgear_core::{Database, Orchestrator, OrchestratorConfig, ProviderRegistry};
use cgear_server::mcp::EAGER_TOOL_NAMES;
use cgear_server::{McpRunScope, OrchestratorMcpService};
use serde_json::json;

fn make_registry() -> ProviderRegistry {
    let registry = ProviderRegistry::new();
    let pi = cgear_provider_pi::PiAdapterConfig::new(ProviderInstanceId::new("pi"))
        .with_binary_path("/bin/false".to_owned());
    registry.register(
        Arc::new(cgear_provider_pi::PiProviderAdapter::new(pi)),
        "Pi",
        true,
    );
    registry
}

async fn setup_service() -> (Orchestrator, ThreadId, OrchestratorMcpService) {
    let db = Database::open_in_memory().expect("open db");
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: RuntimeMode::FullAccess,
            display_name: "mcp-org-test".to_owned(),
            ..Default::default()
        },
    );
    let registry = make_registry();

    let project_id = ProjectId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ProjectCreate {
            command_id: CommandId::generate(),
            project_id: project_id.clone(),
            title: "MCP Organize Project".to_owned(),
            workspace_root: "/tmp/mcp-org-workspace".to_owned(),
            default_model_selection: None,
        })
        .await
        .expect("create project");

    let thread_id = ThreadId::generate();
    orchestrator
        .dispatch(OrchestrationCommand::ThreadCreate {
            command_id: CommandId::generate(),
            thread_id: thread_id.clone(),
            project_id: Some(project_id),
            title: "Organize Target".to_owned(),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "default".to_owned(),
                options: Vec::new(),
            },
            runtime_mode: RuntimeMode::FullAccess,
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
        .expect("create thread");

    let scope = McpRunScope {
        parent_thread_id: thread_id.clone(),
        parent_run_id: RunId::generate(),
            session_epoch: 1,
        effective_runtime_mode: RuntimeMode::FullAccess,
        active: true,
    };
    let mcp = OrchestratorMcpService::new(orchestrator.clone(), registry, scope);
    (orchestrator, thread_id, mcp)
}

#[tokio::test]
async fn organize_and_group_tools_are_deferred_and_discoverable() {
    assert_eq!(EAGER_TOOL_NAMES.len(), 5, "eager MCP tool count must stay at 5");
    let (_orch, _thread_id, mcp) = setup_service().await;

    let search = mcp
        .call_tool("tool_search", &json!({ "query": "organize" }))
        .await
        .expect("tool_search organize");
    let names: Vec<&str> = search["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(names.contains(&"cgear_thread_organize"), "missing cgear_thread_organize: {names:?}");
    assert!(names.contains(&"cgear_thread_group"), "missing cgear_thread_group: {names:?}");
}

#[tokio::test]
async fn thread_organize_supports_all_actions() {
    let (orch, thread_id, mcp) = setup_service().await;

    // pin / unpin
    let res = mcp
        .call_tool(
            "tool_call",
            &json!({ "name": "cgear_thread_organize", "arguments": { "action": "pin" } }),
        )
        .await
        .expect("pin");
    assert_eq!(res["action"], "pin");
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().pinned_at.is_some());

    mcp.call_tool(
        "tool_call",
        &json!({ "name": "cgear_thread_organize", "arguments": { "action": "unpin" } }),
    )
    .await
    .expect("unpin");
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().pinned_at.is_none());

    // snooze (default indefinite) / snooze (explicit until) / unsnooze
    mcp.call_tool(
        "tool_call",
        &json!({ "name": "cgear_thread_organize", "arguments": { "action": "snooze" } }),
    )
    .await
    .expect("snooze indefinite");
    assert_eq!(
        orch.get_thread_shell(&thread_id)
            .unwrap()
            .unwrap()
            .snoozed_until
            .as_ref()
            .map(|t| t.as_str()),
        Some(INDEFINITE_SNOOZE_UNTIL)
    );

    let explicit_until = "2099-05-01T08:30:00.000Z";
    mcp.call_tool(
        "tool_call",
        &json!({
            "name": "cgear_thread_organize",
            "arguments": { "action": "snooze", "until": explicit_until }
        }),
    )
    .await
    .expect("snooze explicit");
    assert_eq!(
        orch.get_thread_shell(&thread_id)
            .unwrap()
            .unwrap()
            .snoozed_until
            .as_ref()
            .map(|t| t.as_str()),
        Some(explicit_until)
    );

    mcp.call_tool(
        "tool_call",
        &json!({ "name": "cgear_thread_organize", "arguments": { "action": "unsnooze" } }),
    )
    .await
    .expect("unsnooze");
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().snoozed_until.is_none());

    // mark_unread
    mcp.call_tool(
        "tool_call",
        &json!({ "name": "cgear_thread_organize", "arguments": { "action": "mark_unread" } }),
    )
    .await
    .expect("mark_unread");
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().unread_override);

    // settle / unsettle
    mcp.call_tool(
        "tool_call",
        &json!({ "name": "cgear_thread_organize", "arguments": { "action": "settle" } }),
    )
    .await
    .expect("settle");
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().settled_at.is_some());

    mcp.call_tool(
        "tool_call",
        &json!({ "name": "cgear_thread_organize", "arguments": { "action": "unsettle" } }),
    )
    .await
    .expect("unsettle");
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().settled_at.is_none());

    // archive / unarchive
    mcp.call_tool(
        "tool_call",
        &json!({ "name": "cgear_thread_organize", "arguments": { "action": "archive" } }),
    )
    .await
    .expect("archive");
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().archived_at.is_some());

    mcp.call_tool(
        "tool_call",
        &json!({ "name": "cgear_thread_organize", "arguments": { "action": "unarchive" } }),
    )
    .await
    .expect("unarchive");
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().archived_at.is_none());

    // invalid action fails
    let err = mcp
        .call_tool(
            "tool_call",
            &json!({ "name": "cgear_thread_organize", "arguments": { "action": "bogus" } }),
        )
        .await
        .expect_err("bogus action");
    assert_eq!(err.code, "invalid_request");
}

#[tokio::test]
async fn thread_group_supports_group_rename_conflict_guard_and_ungroup() {
    let (orch, thread_id, mcp) = setup_service().await;

    // Missing group arg fails.
    let err = mcp
        .call_tool(
            "tool_call",
            &json!({ "name": "cgear_thread_group", "arguments": { "action": "group" } }),
        )
        .await
        .expect_err("missing group");
    assert_eq!(err.code, "invalid_request");

    // Assign group.
    mcp.call_tool(
        "tool_call",
        &json!({
            "name": "cgear_thread_group",
            "arguments": {
                "action": "group",
                "group": { "id": "grp-a", "name": "Alpha", "icon": "rocket", "color": "blue" }
            }
        }),
    )
    .await
    .expect("group alpha");

    // Rename same group preserves omitted icon/color.
    mcp.call_tool(
        "tool_call",
        &json!({
            "name": "cgear_thread_group",
            "arguments": {
                "action": "group",
                "group": { "id": "grp-a", "name": "Alpha Renamed" }
            }
        }),
    )
    .await
    .expect("rename group alpha");
    let group = orch.get_thread_shell(&thread_id).unwrap().unwrap().group.unwrap();
    assert_eq!(group.id, "grp-a");
    assert_eq!(group.name, "Alpha Renamed");
    assert_eq!(group.icon.as_deref(), Some("rocket"));
    assert_eq!(group.color.as_deref(), Some("blue"));

    // Moving to a different group without expectedGroupId is refused.
    let err = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_thread_group",
                "arguments": {
                    "action": "group",
                    "group": { "id": "grp-b", "name": "Beta" }
                }
            }),
        )
        .await
        .expect_err("move without expectedGroupId");
    assert_eq!(err.code, "invalid_request");

    // Moving with wrong expectedGroupId returns conflict.
    let err = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_thread_group",
                "arguments": {
                    "action": "group",
                    "group": { "id": "grp-b", "name": "Beta" },
                    "expectedGroupId": "grp-wrong"
                }
            }),
        )
        .await
        .expect_err("move with wrong expectedGroupId");
    assert_eq!(err.code, "conflict");

    // Moving with matching expectedGroupId succeeds.
    mcp.call_tool(
        "tool_call",
        &json!({
            "name": "cgear_thread_group",
            "arguments": {
                "action": "group",
                "group": { "id": "grp-b", "name": "Beta", "color": "green" },
                "expectedGroupId": "grp-a"
            }
        }),
    )
    .await
    .expect("move with matching expectedGroupId");
    assert_eq!(orch.get_thread_shell(&thread_id).unwrap().unwrap().group.unwrap().id, "grp-b");

    // Ungroup with wrong expectedGroupId returns conflict.
    let err = mcp
        .call_tool(
            "tool_call",
            &json!({
                "name": "cgear_thread_group",
                "arguments": {
                    "action": "ungroup",
                    "expectedGroupId": "grp-a"
                }
            }),
        )
        .await
        .expect_err("ungroup conflict");
    assert_eq!(err.code, "conflict");

    // Ungroup with matching expectedGroupId clears the group.
    mcp.call_tool(
        "tool_call",
        &json!({
            "name": "cgear_thread_group",
            "arguments": {
                "action": "ungroup",
                "expectedGroupId": "grp-b"
            }
        }),
    )
    .await
    .expect("ungroup ok");
    assert!(orch.get_thread_shell(&thread_id).unwrap().unwrap().group.is_none());
}
