use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use cgear_contracts::adapter::{
    ProviderAdapter, ProviderAdapterError, ProviderOpenSessionInput, ProviderRuntimePolicy,
    ProviderStartTurnInput, ProviderTurnMessage,
};
use cgear_contracts::ids::{ProviderInstanceId, RunId, SessionId, ThreadId};
use cgear_contracts::orchestration::{Actor, CreationSource};
use cgear_contracts::permissions::{InteractionMode, RuntimeMode};
use cgear_contracts::provider::ModelSelection;
use cgear_provider_codex::{
    CODEX_DEFAULT_MODEL, CodexAdapterConfig, CodexKnownTurn, CodexKnownTurnStatus,
    CodexProviderAdapter, CodexRevertError, CodexRevertStrategy, CodexRollbackTarget,
    CodexRollbackThreadInput, CodexRpcConnection, CodexRpcError, CodexRpcSpawnOptions,
    MissingKnownTurnsPolicy, resolve_codex_rollback_plan, revert_codex_thread,
    revert_codex_thread_after_turn, revert_codex_thread_from_known_turns,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use uuid::Uuid;

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_fake_revert_codex(dir: &Path, config: &Value) -> (String, PathBuf, PathBuf) {
    let config_path = dir.join("scenario.json");
    let rpc_log = dir.join("rpc.log");
    let script_path = dir.join("fake-codex-revert");
    fs::write(&config_path, serde_json::to_string_pretty(config).unwrap()).unwrap();
    let script = r#"#!/usr/bin/env python3
import json
import os
import sys
import time

if "--version" in sys.argv:
    print("codex-cli 0.179.0")
    sys.exit(0)

config_path = os.environ["FAKE_CODEX_SCENARIO"]
with open(config_path, "r", encoding="utf-8") as f:
    cfg = json.load(f)

rpc_log = os.environ.get("FAKE_CODEX_RPC_LOG")
def log_rpc(obj):
    if not rpc_log:
        return
    with open(rpc_log, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj) + "\n")

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

active_thread_id = cfg.get("threadId", "thr_native_1")
read_count = 0
list_count = 0
resume_count = 0
turns_pages = cfg.get("turnsPages", [])

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    log_rpc(msg)
    msg_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    if method == "initialize":
        send({"id": msg_id, "result": {"userAgent": "fake-codex"}})
    elif method == "initialized":
        pass
    elif method == "thread/start":
        send({"id": msg_id, "result": {"thread": {"id": active_thread_id}}})
    elif method == "thread/resume":
        resume_count += 1
        if cfg.get("resumeError"):
            err = cfg["resumeError"]
            send({"id": msg_id, "error": {"code": err["code"], "message": err["message"]}})
            continue
        resumed_id = cfg.get("resumeThreadId", active_thread_id)
        status_type = cfg.get("resumeStatusType", "idle")
        history_mode = cfg.get("resumeHistoryMode", cfg.get("historyMode", "paginated"))
        thread = {"id": resumed_id, "status": {"type": status_type}}
        if history_mode is not None:
            thread["historyMode"] = history_mode
        if cfg.get("cwd"):
            thread["cwd"] = cfg["cwd"]
        send({"id": msg_id, "result": {"thread": thread}})
    elif method == "thread/read":
        read_count += 1
        delay_ms = cfg.get("readDelayMs", 0)
        if delay_ms > 0:
            signal_file = cfg.get("readSignalFile")
            if signal_file:
                with open(signal_file, "w", encoding="utf-8") as sf:
                    sf.write("entered")
            time.sleep(delay_ms / 1000.0)
        if cfg.get("readError"):
            err = cfg["readError"]
            send({"id": msg_id, "error": {"code": err["code"], "message": err["message"]}})
            continue
        resp_id = cfg.get("readThreadId", active_thread_id)
        status_type = cfg.get("readStatusType", "idle")
        history_mode = cfg.get("historyMode", "paginated")
        thread = {
            "id": resp_id,
            "status": {"type": status_type},
            "updatedAt": cfg.get("updatedAt", 1700000100),
        }
        if history_mode is not None:
            thread["historyMode"] = history_mode
        if cfg.get("cwd"):
            thread["cwd"] = cfg["cwd"]
        send({"id": msg_id, "result": {"thread": thread}})
    elif method == "thread/turns/list":
        if list_count >= len(turns_pages):
            send({"id": msg_id, "result": {"data": [], "nextCursor": None}})
            continue
        page = turns_pages[list_count]
        list_count += 1
        if "error" in page:
            err = page["error"]
            send({"id": msg_id, "error": {"code": err["code"], "message": err["message"]}})
            continue
        data = [{"id": tid, "items": [], "status": "completed", "error": None} for tid in page["turns"]]
        send({
            "id": msg_id,
            "result": {
                "data": data,
                "nextCursor": page.get("nextCursor"),
            },
        })
    elif method == "thread/revert":
        if cfg.get("revertError"):
            err = cfg["revertError"]
            send({"id": msg_id, "error": {"code": err["code"], "message": err["message"]}})
            continue
        resp_id = cfg.get("revertThreadId", active_thread_id)
        thread = {
            "id": resp_id,
            "updatedAt": cfg.get("revertUpdatedAt", 1700000200),
            "turns": cfg.get("revertTurnsField", []),
        }
        send({
            "id": msg_id,
            "result": {
                "thread": thread,
                "turnsBackwardsCursor": cfg.get("turnsBackwardsCursor"),
                "itemsBackwardsCursor": cfg.get("itemsBackwardsCursor"),
            },
        })
    elif method == "turn/start":
        turn_id = cfg.get("startTurnId", "turn_active_1")
        send({"id": msg_id, "result": {"turn": {"id": turn_id, "status": "inProgress"}}})
        if cfg.get("emitApprovalOnTurnStart"):
            send({
                "id": "srv_req_1",
                "method": "item/commandExecution/requestApproval",
                "params": {"command": "echo hi", "reason": "test"},
            })
        elif cfg.get("completeTurnImmediately"):
            send({"method": "turn/completed", "params": {"turn": {"id": turn_id, "status": "completed"}}})
    elif method == "turn/interrupt":
        send({"id": msg_id, "result": {}})
        send({"method": "turn/completed", "params": {"turn": {"id": params.get("turnId"), "status": "interrupted"}}})
    elif msg_id is not None:
        send({"id": msg_id, "error": {"code": -32601, "message": f"unexpected method: {method}"}})
"#;
    fs::write(&script_path, script).unwrap();
    let mut perms = fs::metadata(&script_path).unwrap().permissions();
    perms.set_mode(0o755);
    fs::set_permissions(&script_path, perms).unwrap();
    (
        script_path.to_string_lossy().into_owned(),
        config_path,
        rpc_log,
    )
}

fn read_rpc_log(path: &Path) -> Vec<Value> {
    if !path.exists() {
        return Vec::new();
    }
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

fn methods_called(log: &[Value]) -> Vec<String> {
    log.iter()
        .filter_map(|v| {
            v.get("method")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
        })
        .collect()
}

async fn spawn_raw_conn(
    dir: &Path,
    scenario: Value,
) -> (CodexRpcConnection, PathBuf, tokio::task::JoinHandle<()>) {
    let (binary, config_path, rpc_log) = write_fake_revert_codex(dir, &scenario);
    let mut opts = CodexRpcSpawnOptions::new(binary, vec!["app-server".to_owned()]);
    opts.env.insert(
        "FAKE_CODEX_SCENARIO".to_owned(),
        config_path.to_string_lossy().into_owned(),
    );
    opts.env.insert(
        "FAKE_CODEX_RPC_LOG".to_owned(),
        rpc_log.to_string_lossy().into_owned(),
    );
    let (conn, mut rx) = CodexRpcConnection::spawn(opts).await.expect("spawn fake");
    let drain = tokio::spawn(async move { while rx.recv().await.is_some() {} });
    conn.initialize(Duration::from_secs(5))
        .await
        .expect("initialize");
    (conn, rpc_log, drain)
}

fn make_adapter(
    binary: String,
    config_path: PathBuf,
    rpc_log: PathBuf,
) -> Arc<CodexProviderAdapter> {
    let mut env = BTreeMap::new();
    env.insert(
        "FAKE_CODEX_SCENARIO".to_owned(),
        config_path.to_string_lossy().into_owned(),
    );
    env.insert(
        "FAKE_CODEX_RPC_LOG".to_owned(),
        rpc_log.to_string_lossy().into_owned(),
    );
    Arc::new(CodexProviderAdapter::new(
        CodexAdapterConfig::new(ProviderInstanceId::from("codex-main"))
            .with_binary_path(binary)
            .with_env(env)
            .with_request_timeout(Duration::from_secs(5))
            .with_initialize_timeout(Duration::from_secs(5)),
    ))
}

fn open_input(session_id: &SessionId, thread_id: &ThreadId) -> ProviderOpenSessionInput {
    ProviderOpenSessionInput {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        model_selection: ModelSelection {
            instance_id: ProviderInstanceId::from("codex-main"),
            model: CODEX_DEFAULT_MODEL.to_owned(),
            options: Vec::new(),
        },
        runtime_policy: ProviderRuntimePolicy {
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            cwd: None,
            max_runtime_mode: None,
            env: BTreeMap::new(),
        },
        native_thread_id: None,
        extra_mcp_servers: Vec::new(),
        developer_instructions: None,
    }
}

fn start_turn_input(
    session_id: &SessionId,
    thread_id: &ThreadId,
    run_id: &RunId,
) -> ProviderStartTurnInput {
    ProviderStartTurnInput {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        run_id: run_id.clone(),
        model_selection: ModelSelection {
            instance_id: ProviderInstanceId::from("codex-main"),
            model: CODEX_DEFAULT_MODEL.to_owned(),
            options: Vec::new(),
        },
        runtime_policy: ProviderRuntimePolicy {
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            cwd: None,
            max_runtime_mode: None,
            env: BTreeMap::new(),
        },
        message: ProviderTurnMessage {
            text: "hello".to_owned(),
            sender_thread_id: None,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
        },
        attachments: Vec::new(),
    }
}

fn known_turn(
    thread_id: &ThreadId,
    run_id: &str,
    ordinal: u64,
    status: CodexKnownTurnStatus,
    native_turn_id: Option<&str>,
) -> CodexKnownTurn {
    CodexKnownTurn {
        thread_id: thread_id.clone(),
        run_id: RunId::from(run_id),
        ordinal,
        status,
        native_turn_id: native_turn_id.map(ToOwned::to_owned),
    }
}

#[test]
fn resolve_plan_validates_turns_and_selects_strategy() {
    let thread_id = ThreadId::from("thr_app_1");
    let foreign_thread = ThreadId::from("thr_other");
    let session_id = SessionId::from("ses_1");

    // 1. Foreign turn rejected.
    let err = resolve_codex_rollback_plan(&CodexRollbackThreadInput {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        expected_native_thread_id: "thr_native_1".to_owned(),
        target: CodexRollbackTarget::ThreadStart,
        known_turns: vec![known_turn(
            &foreign_thread,
            "run_1",
            1,
            CodexKnownTurnStatus::Completed,
            Some("t1"),
        )],
        missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
        resume_if_not_loaded: false,
        resume_cwd: None,
        resume_model: None,
        resume_runtime_mode: None,
        resume_developer_instructions: None,
    })
    .unwrap_err();
    assert!(matches!(err, CodexRevertError::ForeignTurn { .. }));

    // 2. Unknown target rejected.
    let err = resolve_codex_rollback_plan(&CodexRollbackThreadInput {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        expected_native_thread_id: "thr_native_1".to_owned(),
        target: CodexRollbackTarget::AfterTurn {
            run_id: RunId::from("missing"),
            expected_native_turn_id: None,
        },
        known_turns: vec![known_turn(
            &thread_id,
            "run_1",
            1,
            CodexKnownTurnStatus::Completed,
            Some("t1"),
        )],
        missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
        resume_if_not_loaded: false,
        resume_cwd: None,
        resume_model: None,
        resume_runtime_mode: None,
        resume_developer_instructions: None,
    })
    .unwrap_err();
    assert!(matches!(err, CodexRevertError::UnknownTargetTurn { .. }));

    // 3. Target native_turn_id mismatch rejected.
    let err = resolve_codex_rollback_plan(&CodexRollbackThreadInput {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        expected_native_thread_id: "thr_native_1".to_owned(),
        target: CodexRollbackTarget::AfterTurn {
            run_id: RunId::from("run_1"),
            expected_native_turn_id: Some("t_wrong".to_owned()),
        },
        known_turns: vec![known_turn(
            &thread_id,
            "run_1",
            1,
            CodexKnownTurnStatus::Completed,
            Some("t1"),
        )],
        missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
        resume_if_not_loaded: false,
        resume_cwd: None,
        resume_model: None,
        resume_runtime_mode: None,
        resume_developer_instructions: None,
    })
    .unwrap_err();
    assert!(matches!(err, CodexRevertError::TargetTurnIdMismatch { .. }));

    // 4. Duplicate native turn ID rejected.
    let err = resolve_codex_rollback_plan(&CodexRollbackThreadInput {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        expected_native_thread_id: "thr_native_1".to_owned(),
        target: CodexRollbackTarget::ThreadStart,
        known_turns: vec![
            known_turn(
                &thread_id,
                "run_1",
                1,
                CodexKnownTurnStatus::Completed,
                Some("t1"),
            ),
            known_turn(
                &thread_id,
                "run_2",
                2,
                CodexKnownTurnStatus::Completed,
                Some("t1"),
            ),
        ],
        missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
        resume_if_not_loaded: false,
        resume_cwd: None,
        resume_model: None,
        resume_runtime_mode: None,
        resume_developer_instructions: None,
    })
    .unwrap_err();
    assert!(matches!(err, CodexRevertError::InvalidRequest(_)));

    // 5. Active turn after target rejected.
    let err = resolve_codex_rollback_plan(&CodexRollbackThreadInput {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        expected_native_thread_id: "thr_native_1".to_owned(),
        target: CodexRollbackTarget::AfterTurn {
            run_id: RunId::from("run_1"),
            expected_native_turn_id: Some("t1".to_owned()),
        },
        known_turns: vec![
            known_turn(
                &thread_id,
                "run_1",
                1,
                CodexKnownTurnStatus::Completed,
                Some("t1"),
            ),
            known_turn(
                &thread_id,
                "run_2",
                2,
                CodexKnownTurnStatus::Running,
                Some("t2"),
            ),
        ],
        missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
        resume_if_not_loaded: false,
        resume_cwd: None,
        resume_model: None,
        resume_runtime_mode: None,
        resume_developer_instructions: None,
    })
    .unwrap_err();
    assert!(matches!(err, CodexRevertError::ThreadBusy(_)));

    // 6. Missing native turn IDs when target has none and later terminal turns have none.
    let err = resolve_codex_rollback_plan(&CodexRollbackThreadInput {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        expected_native_thread_id: "thr_native_1".to_owned(),
        target: CodexRollbackTarget::ThreadStart,
        known_turns: vec![known_turn(
            &thread_id,
            "run_1",
            1,
            CodexKnownTurnStatus::Completed,
            None,
        )],
        missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
        resume_if_not_loaded: false,
        resume_cwd: None,
        resume_model: None,
        resume_runtime_mode: None,
        resume_developer_instructions: None,
    })
    .unwrap_err();
    assert!(matches!(err, CodexRevertError::MissingNativeTurnIds(_)));

    // 7. AfterTurn skips failed turn with no native_turn_id when counting expected_reverted_turns.
    let plan = resolve_codex_rollback_plan(&CodexRollbackThreadInput {
        session_id: session_id.clone(),
        thread_id: thread_id.clone(),
        expected_native_thread_id: "thr_native_1".to_owned(),
        target: CodexRollbackTarget::AfterTurn {
            run_id: RunId::from("run_1"),
            expected_native_turn_id: Some("t1".to_owned()),
        },
        known_turns: vec![
            known_turn(
                &thread_id,
                "run_1",
                1,
                CodexKnownTurnStatus::Completed,
                Some("t1"),
            ),
            known_turn(&thread_id, "run_2", 2, CodexKnownTurnStatus::Failed, None),
            known_turn(
                &thread_id,
                "run_3",
                3,
                CodexKnownTurnStatus::Completed,
                Some("t3"),
            ),
        ],
        missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
        resume_if_not_loaded: false,
        resume_cwd: None,
        resume_model: None,
        resume_runtime_mode: None,
        resume_developer_instructions: None,
    })
    .unwrap();
    assert_eq!(plan.resolved_rollback_turn_count, 1);
    assert_eq!(
        plan.strategy,
        CodexRevertStrategy::AfterTurn {
            kept_native_turn_id: "t1".to_owned(),
            expected_reverted_turns: 1,
        }
    );

    // 8. ThreadStart chooses FromKnownTurns.
    let plan = resolve_codex_rollback_plan(&CodexRollbackThreadInput {
        session_id,
        thread_id: thread_id.clone(),
        expected_native_thread_id: "thr_native_1".to_owned(),
        target: CodexRollbackTarget::ThreadStart,
        known_turns: vec![
            known_turn(
                &thread_id,
                "run_2",
                2,
                CodexKnownTurnStatus::Interrupted,
                Some("t2"),
            ),
            known_turn(
                &thread_id,
                "run_1",
                1,
                CodexKnownTurnStatus::Completed,
                Some("t1"),
            ),
        ],
        missing_known_turns_policy: MissingKnownTurnsPolicy::ReadOnlyIfAlreadyReverted,
        resume_if_not_loaded: false,
        resume_cwd: None,
        resume_model: None,
        resume_runtime_mode: None,
        resume_developer_instructions: None,
    })
    .unwrap();
    assert_eq!(
        plan.strategy,
        CodexRevertStrategy::FromKnownTurns {
            native_turn_ids: vec!["t1".to_owned(), "t2".to_owned()],
            missing_policy: MissingKnownTurnsPolicy::ReadOnlyIfAlreadyReverted,
        }
    );
}

#[tokio::test]
async fn low_level_revert_by_count_pages_and_guards() {
    let dir = TempDir::new("cgear-codex-revert-count");
    let (conn, rpc_log, drain) = spawn_raw_conn(
        dir.path(),
        json!({
            "threadId": "thr_1",
            "turnsPages": [
                { "turns": ["newest", "middle"], "nextCursor": "older" },
                { "turns": ["boundary"], "nextCursor": null }
            ],
            "turnsBackwardsCursor": "cur_t",
            "itemsBackwardsCursor": "cur_i"
        }),
    )
    .await;

    let res = revert_codex_thread(&conn, "thr_1", 3, Duration::from_secs(5))
        .await
        .expect("revert by count");
    assert!(res.reverted);
    assert_eq!(res.native_thread_id, "thr_1");
    assert_eq!(res.before_turn_id.as_deref(), Some("boundary"));
    assert_eq!(res.reverted_turn_count, 3);
    assert_eq!(res.turns_backwards_cursor.as_deref(), Some("cur_t"));
    assert_eq!(res.items_backwards_cursor.as_deref(), Some("cur_i"));

    let log = read_rpc_log(&rpc_log);
    assert_eq!(log[2]["method"], "thread/turns/list");
    assert_eq!(log[2]["params"]["limit"], 3);
    assert_eq!(log[2]["params"]["cursor"], Value::Null);
    assert_eq!(log[3]["method"], "thread/turns/list");
    assert_eq!(log[3]["params"]["limit"], 1);
    assert_eq!(log[3]["params"]["cursor"], "older");
    assert_eq!(log[4]["method"], "thread/revert");
    assert_eq!(
        log[4]["params"],
        json!({ "threadId": "thr_1", "beforeTurnId": "boundary" })
    );
    conn.terminate().await;
    drain.abort();

    // Insufficient turns must reject without calling thread/revert.
    let dir2 = TempDir::new("cgear-codex-revert-insufficient");
    let (conn2, rpc_log2, drain2) = spawn_raw_conn(
        dir2.path(),
        json!({
            "threadId": "thr_1",
            "turnsPages": [
                { "turns": ["newest", "older"], "nextCursor": null }
            ]
        }),
    )
    .await;
    let err = revert_codex_thread(&conn2, "thr_1", 3, Duration::from_secs(5))
        .await
        .unwrap_err();
    assert_eq!(
        err,
        CodexRevertError::InsufficientTurns {
            thread_id: "thr_1".to_owned(),
            requested: 3,
            available: 2,
        }
    );
    let methods = methods_called(&read_rpc_log(&rpc_log2));
    assert!(!methods.iter().any(|m| m == "thread/revert"));
    conn2.terminate().await;
    drain2.abort();

    // Repeated cursor must reject.
    let dir3 = TempDir::new("cgear-codex-revert-cycle");
    let (conn3, rpc_log3, drain3) = spawn_raw_conn(
        dir3.path(),
        json!({
            "threadId": "thr_1",
            "turnsPages": [
                { "turns": ["newest"], "nextCursor": "loop" },
                { "turns": ["middle"], "nextCursor": "loop" }
            ]
        }),
    )
    .await;
    let err = revert_codex_thread(&conn3, "thr_1", 5, Duration::from_secs(5))
        .await
        .unwrap_err();
    assert_eq!(
        err,
        CodexRevertError::RepeatedCursor {
            thread_id: "thr_1".to_owned()
        }
    );
    assert!(
        !methods_called(&read_rpc_log(&rpc_log3))
            .iter()
            .any(|m| m == "thread/revert")
    );
    conn3.terminate().await;
    drain3.abort();

    // Duplicate turn ID across pages must reject.
    let dir4 = TempDir::new("cgear-codex-revert-dup");
    let (conn4, _, drain4) = spawn_raw_conn(
        dir4.path(),
        json!({
            "threadId": "thr_1",
            "turnsPages": [
                { "turns": ["t2", "t1"], "nextCursor": "p2" },
                { "turns": ["t1"], "nextCursor": null }
            ]
        }),
    )
    .await;
    let err = revert_codex_thread(&conn4, "thr_1", 3, Duration::from_secs(5))
        .await
        .unwrap_err();
    assert!(matches!(err, CodexRevertError::InvalidPayload { .. }));
    conn4.terminate().await;
    drain4.abort();
}

#[tokio::test]
async fn low_level_revert_after_turn_handles_pages_noop_missing_and_identity() {
    // Reverts from turn just newer than kept across pages (including unrecorded turn).
    let dir = TempDir::new("cgear-codex-revert-after");
    let (conn, rpc_log, drain) = spawn_raw_conn(
        dir.path(),
        json!({
            "threadId": "thr_1",
            "turnsPages": [
                { "turns": ["newest", "unrecorded"], "nextCursor": "older" },
                { "turns": ["kept", "oldest"], "nextCursor": null }
            ]
        }),
    )
    .await;
    let res = revert_codex_thread_after_turn(&conn, "thr_1", "kept", 1, Duration::from_secs(5))
        .await
        .expect("after turn revert");
    assert!(res.reverted);
    assert_eq!(res.before_turn_id.as_deref(), Some("unrecorded"));
    assert_eq!(res.reverted_turn_count, 2);
    let log = read_rpc_log(&rpc_log);
    assert_eq!(log[2]["params"]["limit"], 2);
    assert_eq!(log[4]["method"], "thread/revert");
    assert_eq!(log[4]["params"]["beforeTurnId"], "unrecorded");
    conn.terminate().await;
    drain.abort();

    // Idempotent no-op when kept is newest.
    let dir2 = TempDir::new("cgear-codex-revert-after-noop");
    let (conn2, rpc_log2, drain2) = spawn_raw_conn(
        dir2.path(),
        json!({
            "threadId": "thr_1",
            "turnsPages": [
                { "turns": ["kept", "oldest"], "nextCursor": null }
            ]
        }),
    )
    .await;
    let res = revert_codex_thread_after_turn(&conn2, "thr_1", "kept", 1, Duration::from_secs(5))
        .await
        .expect("after turn noop");
    assert!(!res.reverted);
    assert_eq!(res.before_turn_id, None);
    assert_eq!(res.reverted_turn_count, 0);
    let methods = methods_called(&read_rpc_log(&rpc_log2));
    assert!(methods.iter().any(|m| m == "thread/read"));
    assert!(!methods.iter().any(|m| m == "thread/revert"));
    conn2.terminate().await;
    drain2.abort();

    // Missing kept turn must fail without calling thread/revert.
    let dir3 = TempDir::new("cgear-codex-revert-after-missing");
    let (conn3, rpc_log3, drain3) = spawn_raw_conn(
        dir3.path(),
        json!({
            "threadId": "thr_1",
            "turnsPages": [
                { "turns": ["newest", "older"], "nextCursor": null }
            ]
        }),
    )
    .await;
    let err = revert_codex_thread_after_turn(&conn3, "thr_1", "kept", 1, Duration::from_secs(5))
        .await
        .unwrap_err();
    assert_eq!(
        err,
        CodexRevertError::TurnNotFound {
            thread_id: "thr_1".to_owned(),
            turn_id: "kept".to_owned(),
        }
    );
    assert!(
        !methods_called(&read_rpc_log(&rpc_log3))
            .iter()
            .any(|m| m == "thread/revert")
    );
    conn3.terminate().await;
    drain3.abort();

    // Mismatched thread.id in thread/revert response must fail.
    let dir4 = TempDir::new("cgear-codex-revert-mismatch-id");
    let (conn4, _, drain4) = spawn_raw_conn(
        dir4.path(),
        json!({
            "threadId": "thr_1",
            "revertThreadId": "thr_other",
            "turnsPages": [
                { "turns": ["t2", "t1"], "nextCursor": null }
            ]
        }),
    )
    .await;
    let err = revert_codex_thread_after_turn(&conn4, "thr_1", "t1", 1, Duration::from_secs(5))
        .await
        .unwrap_err();
    assert!(matches!(err, CodexRevertError::ThreadIdMismatch { .. }));
    conn4.terminate().await;
    drain4.abort();

    // Non-empty turns in thread/revert response must fail.
    let dir5 = TempDir::new("cgear-codex-revert-nonempty-turns");
    let (conn5, _, drain5) = spawn_raw_conn(
        dir5.path(),
        json!({
            "threadId": "thr_1",
            "revertTurnsField": [{ "id": "t2" }],
            "turnsPages": [
                { "turns": ["t2", "t1"], "nextCursor": null }
            ]
        }),
    )
    .await;
    let err = revert_codex_thread_after_turn(&conn5, "thr_1", "t1", 1, Duration::from_secs(5))
        .await
        .unwrap_err();
    assert!(matches!(err, CodexRevertError::InvalidPayload { .. }));
    conn5.terminate().await;
    drain5.abort();
}

#[tokio::test]
async fn low_level_revert_from_known_turns_and_missing_policy() {
    let dir = TempDir::new("cgear-codex-revert-known");
    let (conn, rpc_log, drain) = spawn_raw_conn(
        dir.path(),
        json!({
            "threadId": "thr_1",
            "turnsPages": [
                { "turns": ["unrecorded_new", "second_t"], "nextCursor": "p2" },
                { "turns": ["first_t"], "nextCursor": "prefix" }
            ]
        }),
    )
    .await;
    let res = revert_codex_thread_from_known_turns(
        &conn,
        "thr_1",
        &[
            "first_t".to_owned(),
            "second_t".to_owned(),
            "missing_t".to_owned(),
        ],
        MissingKnownTurnsPolicy::Reject,
        Duration::from_secs(5),
    )
    .await
    .expect("from known turns");
    assert!(res.reverted);
    assert_eq!(res.before_turn_id.as_deref(), Some("first_t"));
    assert_eq!(res.reverted_turn_count, 3);
    assert_eq!(res.matched_known_turn_ids, vec!["second_t", "first_t"]);
    assert_eq!(res.missing_known_turn_ids, vec!["missing_t"]);
    let log = read_rpc_log(&rpc_log);
    assert_eq!(log[4]["method"], "thread/turns/list");
    assert_eq!(log[4]["params"]["cursor"], "prefix");
    assert_eq!(log[5]["method"], "thread/revert");
    assert_eq!(log[5]["params"]["beforeTurnId"], "first_t");
    conn.terminate().await;
    drain.abort();

    // Empty input rejected immediately.
    let dir_empty = TempDir::new("cgear-codex-revert-known-empty");
    let (conn_empty, rpc_empty, drain_empty) = spawn_raw_conn(dir_empty.path(), json!({})).await;
    let err = revert_codex_thread_from_known_turns(
        &conn_empty,
        "thr_1",
        &[],
        MissingKnownTurnsPolicy::ReadOnlyIfAlreadyReverted,
        Duration::from_secs(5),
    )
    .await
    .unwrap_err();
    assert!(matches!(err, CodexRevertError::InvalidRequest(_)));
    assert!(
        !methods_called(&read_rpc_log(&rpc_empty))
            .iter()
            .any(|m| m == "thread/revert")
    );
    conn_empty.terminate().await;
    drain_empty.abort();

    // Missing all known turns: Reject fails; ReadOnlyIfAlreadyReverted calls thread/read.
    let dir2 = TempDir::new("cgear-codex-revert-known-missing");
    let (conn2, rpc_log2, drain2) = spawn_raw_conn(
        dir2.path(),
        json!({
            "threadId": "thr_1",
            "turnsPages": [
                { "turns": ["newer_kept"], "nextCursor": null },
                { "turns": ["newer_kept"], "nextCursor": null }
            ]
        }),
    )
    .await;
    let err = revert_codex_thread_from_known_turns(
        &conn2,
        "thr_1",
        &["gone_1".to_owned(), "gone_2".to_owned()],
        MissingKnownTurnsPolicy::Reject,
        Duration::from_secs(5),
    )
    .await
    .unwrap_err();
    assert_eq!(
        err,
        CodexRevertError::UnknownKnownTurns {
            thread_id: "thr_1".to_owned(),
            requested: vec!["gone_1".to_owned(), "gone_2".to_owned()],
        }
    );

    let noop = revert_codex_thread_from_known_turns(
        &conn2,
        "thr_1",
        &["gone_1".to_owned()],
        MissingKnownTurnsPolicy::ReadOnlyIfAlreadyReverted,
        Duration::from_secs(5),
    )
    .await
    .expect("read only retry");
    assert!(!noop.reverted);
    assert_eq!(noop.missing_known_turn_ids, vec!["gone_1"]);
    let methods = methods_called(&read_rpc_log(&rpc_log2));
    assert!(methods.iter().any(|m| m == "thread/read"));
    assert!(!methods.iter().any(|m| m == "thread/revert"));
    conn2.terminate().await;
    drain2.abort();
}

#[tokio::test]
async fn adapter_rollback_native_thread_happy_path_and_resume() {
    // 1. Loaded paginated thread happy path.
    let dir = TempDir::new("cgear-codex-adapter-revert-ok");
    let (binary, config_path, rpc_log) = write_fake_revert_codex(
        dir.path(),
        &json!({
            "threadId": "thr_native_1",
            "historyMode": "paginated",
            "readStatusType": "idle",
            "turnsPages": [
                { "turns": ["t2", "t1"], "nextCursor": null }
            ],
            "revertUpdatedAt": 1700000999
        }),
    );
    let adapter = make_adapter(binary, config_path, rpc_log.clone());
    let session_id = SessionId::from("ses_ok");
    let thread_id = ThreadId::from("thr_app_ok");
    let (tx, _rx) = mpsc::unbounded_channel();
    let native_id = adapter
        .open_session(open_input(&session_id, &thread_id), tx)
        .await
        .expect("open session");
    assert_eq!(native_id, "thr_native_1");

    let out = adapter
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: session_id.clone(),
            thread_id: thread_id.clone(),
            expected_native_thread_id: "thr_native_1".to_owned(),
            target: CodexRollbackTarget::AfterTurn {
                run_id: RunId::from("run_1"),
                expected_native_turn_id: Some("t1".to_owned()),
            },
            known_turns: vec![
                known_turn(
                    &thread_id,
                    "run_1",
                    1,
                    CodexKnownTurnStatus::Completed,
                    Some("t1"),
                ),
                known_turn(
                    &thread_id,
                    "run_2",
                    2,
                    CodexKnownTurnStatus::Completed,
                    Some("t2"),
                ),
            ],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: false,
            resume_cwd: None,
            resume_model: None,
            resume_runtime_mode: None,
            resume_developer_instructions: None,
        })
        .await
        .expect("rollback native thread");
    assert!(out.reverted);
    assert!(!out.resumed_before_revert);
    assert_eq!(out.before_turn_id.as_deref(), Some("t2"));
    assert_eq!(out.kept_native_turn_id.as_deref(), Some("t1"));
    assert_eq!(out.resolved_rollback_turn_count, 1);
    assert_eq!(out.reverted_turn_count, 1);
    assert_eq!(out.updated_at, Some(json!(1700000999)));
    adapter.close_session(&session_id).await.unwrap();

    // 2. notLoaded thread: rejected when resume_if_not_loaded=false, resumed when true.
    let dir2 = TempDir::new("cgear-codex-adapter-revert-resume");
    let (binary2, config_path2, rpc_log2) = write_fake_revert_codex(
        dir2.path(),
        &json!({
            "threadId": "thr_native_2",
            "historyMode": "paginated",
            "readStatusType": "notLoaded",
            "resumeStatusType": "idle",
            "cwd": "/tmp/ws",
            "turnsPages": [
                { "turns": ["t2", "t1"], "nextCursor": null }
            ]
        }),
    );
    let adapter2 = make_adapter(binary2, config_path2, rpc_log2.clone());
    let sid2 = SessionId::from("ses_resume");
    let tid2 = ThreadId::from("thr_app_resume");
    let (tx2, _rx2) = mpsc::unbounded_channel();
    adapter2
        .open_session(open_input(&sid2, &tid2), tx2)
        .await
        .unwrap();

    let err = adapter2
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: sid2.clone(),
            thread_id: tid2.clone(),
            expected_native_thread_id: "thr_native_2".to_owned(),
            target: CodexRollbackTarget::ThreadStart,
            known_turns: vec![known_turn(
                &tid2,
                "run_1",
                1,
                CodexKnownTurnStatus::Completed,
                Some("t1"),
            )],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: false,
            resume_cwd: None,
            resume_model: None,
            resume_runtime_mode: None,
            resume_developer_instructions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, CodexRevertError::ThreadNotLoaded { .. }));

    let out2 = adapter2
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: sid2.clone(),
            thread_id: tid2.clone(),
            expected_native_thread_id: "thr_native_2".to_owned(),
            target: CodexRollbackTarget::AfterTurn {
                run_id: RunId::from("run_1"),
                expected_native_turn_id: Some("t1".to_owned()),
            },
            known_turns: vec![
                known_turn(
                    &tid2,
                    "run_1",
                    1,
                    CodexKnownTurnStatus::Completed,
                    Some("t1"),
                ),
                known_turn(
                    &tid2,
                    "run_2",
                    2,
                    CodexKnownTurnStatus::Completed,
                    Some("t2"),
                ),
            ],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: true,
            resume_cwd: None,
            resume_model: Some("gpt-5.4".to_owned()),
            resume_runtime_mode: Some(RuntimeMode::ApprovalRequired),
            resume_developer_instructions: None,
        })
        .await
        .expect("resume and rollback");
    assert!(out2.reverted);
    assert!(out2.resumed_before_revert);
    let log2 = read_rpc_log(&rpc_log2);
    let resume_call = log2
        .iter()
        .find(|v| v.get("method").and_then(Value::as_str) == Some("thread/resume"))
        .expect("thread/resume called");
    assert_eq!(resume_call["params"]["excludeTurns"], true);
    assert_eq!(resume_call["params"]["cwd"], "/tmp/ws");
    assert_eq!(resume_call["params"]["model"], "gpt-5.4");
    adapter2.close_session(&sid2).await.unwrap();

    // 3. Mismatched thread ID from thread/resume must be rejected without calling thread/revert.
    let dir3 = TempDir::new("cgear-codex-adapter-revert-resume-mismatch");
    let (binary3, config_path3, rpc_log3) = write_fake_revert_codex(
        dir3.path(),
        &json!({
            "threadId": "thr_native_3",
            "historyMode": "paginated",
            "readStatusType": "notLoaded",
            "resumeThreadId": "thr_wrong_resumed",
            "turnsPages": [
                { "turns": ["t2", "t1"], "nextCursor": null }
            ]
        }),
    );
    let adapter3 = make_adapter(binary3, config_path3, rpc_log3.clone());
    let sid3 = SessionId::from("ses_mismatch");
    let tid3 = ThreadId::from("thr_app_mismatch");
    let (tx3, _rx3) = mpsc::unbounded_channel();
    adapter3
        .open_session(open_input(&sid3, &tid3), tx3)
        .await
        .unwrap();
    let err = adapter3
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: sid3.clone(),
            thread_id: tid3.clone(),
            expected_native_thread_id: "thr_native_3".to_owned(),
            target: CodexRollbackTarget::ThreadStart,
            known_turns: vec![known_turn(
                &tid3,
                "run_1",
                1,
                CodexKnownTurnStatus::Completed,
                Some("t1"),
            )],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: true,
            resume_cwd: None,
            resume_model: None,
            resume_runtime_mode: None,
            resume_developer_instructions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, CodexRevertError::ThreadIdMismatch { .. }));
    assert!(
        !methods_called(&read_rpc_log(&rpc_log3))
            .iter()
            .any(|m| m == "thread/revert")
    );
    adapter3.close_session(&sid3).await.unwrap();
}

#[tokio::test]
async fn adapter_rollback_rejects_legacy_busy_mismatch_and_remote_errors() {
    // 1. Legacy historyMode rejected.
    let dir = TempDir::new("cgear-codex-adapter-legacy");
    let (binary, config_path, rpc_log) = write_fake_revert_codex(
        dir.path(),
        &json!({
            "threadId": "thr_legacy",
            "historyMode": "legacy",
            "readStatusType": "idle"
        }),
    );
    let adapter = make_adapter(binary, config_path, rpc_log.clone());
    let sid = SessionId::from("ses_legacy");
    let tid = ThreadId::from("thr_app_legacy");
    let (tx, _rx) = mpsc::unbounded_channel();
    adapter
        .open_session(open_input(&sid, &tid), tx)
        .await
        .unwrap();
    let err = adapter
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            expected_native_thread_id: "thr_legacy".to_owned(),
            target: CodexRollbackTarget::ThreadStart,
            known_turns: vec![known_turn(
                &tid,
                "run_1",
                1,
                CodexKnownTurnStatus::Completed,
                Some("t1"),
            )],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: false,
            resume_cwd: None,
            resume_model: None,
            resume_runtime_mode: None,
            resume_developer_instructions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(
        err,
        CodexRevertError::UnsupportedHistoryMode { .. }
    ));
    let methods = methods_called(&read_rpc_log(&rpc_log));
    assert!(
        !methods
            .iter()
            .any(|m| m == "thread/turns/list" || m == "thread/revert")
    );
    adapter.close_session(&sid).await.unwrap();

    // 2. Active thread status in thread/read rejected.
    let dir2 = TempDir::new("cgear-codex-adapter-active-read");
    let (binary2, config_path2, rpc_log2) = write_fake_revert_codex(
        dir2.path(),
        &json!({
            "threadId": "thr_active",
            "historyMode": "paginated",
            "readStatusType": "active"
        }),
    );
    let adapter2 = make_adapter(binary2, config_path2, rpc_log2.clone());
    let sid2 = SessionId::from("ses_active");
    let tid2 = ThreadId::from("thr_app_active");
    let (tx2, _rx2) = mpsc::unbounded_channel();
    adapter2
        .open_session(open_input(&sid2, &tid2), tx2)
        .await
        .unwrap();
    let err = adapter2
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: sid2.clone(),
            thread_id: tid2.clone(),
            expected_native_thread_id: "thr_active".to_owned(),
            target: CodexRollbackTarget::ThreadStart,
            known_turns: vec![],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: false,
            resume_cwd: None,
            resume_model: None,
            resume_runtime_mode: None,
            resume_developer_instructions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, CodexRevertError::ThreadBusy(_)));
    adapter2.close_session(&sid2).await.unwrap();

    // 3. Session active turn / pending approval rejected without RPC, and remote revert error surfaced.
    let dir3 = TempDir::new("cgear-codex-adapter-busy-session");
    let (binary3, config_path3, rpc_log3) = write_fake_revert_codex(
        dir3.path(),
        &json!({
            "threadId": "thr_busy",
            "historyMode": "paginated",
            "readStatusType": "idle",
            "emitApprovalOnTurnStart": true,
            "revertError": { "code": -32001, "message": "rollout locked" },
            "turnsPages": [
                { "turns": ["t2", "t1"], "nextCursor": null }
            ]
        }),
    );
    let adapter3 = make_adapter(binary3, config_path3, rpc_log3.clone());
    let sid3 = SessionId::from("ses_busy");
    let tid3 = ThreadId::from("thr_app_busy");
    let (tx3, _rx3) = mpsc::unbounded_channel();
    adapter3
        .open_session(open_input(&sid3, &tid3), tx3)
        .await
        .unwrap();

    // Wrong expected native thread ID.
    let err = adapter3
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: sid3.clone(),
            thread_id: tid3.clone(),
            expected_native_thread_id: "thr_wrong".to_owned(),
            target: CodexRollbackTarget::ThreadStart,
            known_turns: vec![],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: false,
            resume_cwd: None,
            resume_model: None,
            resume_runtime_mode: None,
            resume_developer_instructions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, CodexRevertError::ThreadIdMismatch { .. }));

    // Active turn blocks rollback.
    adapter3
        .start_turn(start_turn_input(&sid3, &tid3, &RunId::from("run_live")))
        .await
        .unwrap();
    let err = adapter3
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: sid3.clone(),
            thread_id: tid3.clone(),
            expected_native_thread_id: "thr_busy".to_owned(),
            target: CodexRollbackTarget::ThreadStart,
            known_turns: vec![],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: false,
            resume_cwd: None,
            resume_model: None,
            resume_runtime_mode: None,
            resume_developer_instructions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, CodexRevertError::ThreadBusy(_)));
    adapter3
        .interrupt_turn(cgear_contracts::adapter::ProviderInterruptTurnInput {
            session_id: sid3.clone(),
            thread_id: tid3.clone(),
            run_id: RunId::from("run_live"),
        })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;

    // Remote revert error surfaced cleanly with original code/message.
    let err = adapter3
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: sid3.clone(),
            thread_id: tid3.clone(),
            expected_native_thread_id: "thr_busy".to_owned(),
            target: CodexRollbackTarget::AfterTurn {
                run_id: RunId::from("run_1"),
                expected_native_turn_id: Some("t1".to_owned()),
            },
            known_turns: vec![
                known_turn(
                    &tid3,
                    "run_1",
                    1,
                    CodexKnownTurnStatus::Completed,
                    Some("t1"),
                ),
                known_turn(
                    &tid3,
                    "run_2",
                    2,
                    CodexKnownTurnStatus::Completed,
                    Some("t2"),
                ),
            ],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: false,
            resume_cwd: None,
            resume_model: None,
            resume_runtime_mode: None,
            resume_developer_instructions: None,
        })
        .await
        .unwrap_err();
    match err {
        CodexRevertError::Rpc(CodexRpcError::Remote {
            method,
            code,
            message,
            ..
        }) => {
            assert_eq!(method, "thread/revert");
            assert_eq!(code, -32001);
            assert_eq!(message, "rollout locked");
        }
        other => panic!("expected Remote revert error, got {other:?}"),
    }

    // 4. Verified no-op (AfterTurn at newest turn) still checks thread/read identity.
    let dir4 = TempDir::new("cgear-codex-adapter-noop-mismatch");
    let (binary4, config_path4, rpc_log4) = write_fake_revert_codex(
        dir4.path(),
        &json!({
            "threadId": "thr_noop",
            "readThreadId": "thr_wrong_read",
            "historyMode": "paginated",
            "readStatusType": "idle"
        }),
    );
    let adapter4 = make_adapter(binary4, config_path4, rpc_log4.clone());
    let sid4 = SessionId::from("ses_noop");
    let tid4 = ThreadId::from("thr_app_noop");
    let (tx4, _rx4) = mpsc::unbounded_channel();
    adapter4
        .open_session(open_input(&sid4, &tid4), tx4)
        .await
        .unwrap();
    let err = adapter4
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: sid4.clone(),
            thread_id: tid4.clone(),
            expected_native_thread_id: "thr_noop".to_owned(),
            target: CodexRollbackTarget::AfterTurn {
                run_id: RunId::from("run_1"),
                expected_native_turn_id: Some("t1".to_owned()),
            },
            known_turns: vec![known_turn(
                &tid4,
                "run_1",
                1,
                CodexKnownTurnStatus::Completed,
                Some("t1"),
            )],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: false,
            resume_cwd: None,
            resume_model: None,
            resume_runtime_mode: None,
            resume_developer_instructions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, CodexRevertError::ThreadIdMismatch { .. }));
    assert!(
        !methods_called(&read_rpc_log(&rpc_log4))
            .iter()
            .any(|m| m == "thread/revert")
    );
    adapter4.close_session(&sid4).await.unwrap();

    // Closed session rejected after close.
    adapter3.close_session(&sid3).await.unwrap();
    let err = adapter3
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: sid3,
            thread_id: tid3,
            expected_native_thread_id: "thr_busy".to_owned(),
            target: CodexRollbackTarget::ThreadStart,
            known_turns: vec![],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: false,
            resume_cwd: None,
            resume_model: None,
            resume_runtime_mode: None,
            resume_developer_instructions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, CodexRevertError::SessionClosed(_)));
}

#[tokio::test]
async fn adapter_rollback_in_flight_blocks_concurrent_start_and_rollback_then_releases() {
    let dir = TempDir::new("cgear-codex-adapter-flight");
    let signal_file = dir.path().join("read_entered");
    let (binary, config_path, rpc_log) = write_fake_revert_codex(
        dir.path(),
        &json!({
            "threadId": "thr_flight",
            "historyMode": "paginated",
            "readStatusType": "idle",
            "readDelayMs": 250,
            "readSignalFile": signal_file.to_string_lossy(),
            "completeTurnImmediately": true,
            "turnsPages": [
                { "turns": ["t2", "t1"], "nextCursor": null }
            ]
        }),
    );
    let adapter = make_adapter(binary, config_path, rpc_log);
    let sid = SessionId::from("ses_flight");
    let tid = ThreadId::from("thr_app_flight");
    let (tx, _rx) = mpsc::unbounded_channel();
    adapter
        .open_session(open_input(&sid, &tid), tx)
        .await
        .unwrap();

    let adapter_bg = Arc::clone(&adapter);
    let sid_bg = sid.clone();
    let tid_bg = tid.clone();
    let rollback_task = tokio::spawn(async move {
        adapter_bg
            .rollback_native_thread(CodexRollbackThreadInput {
                session_id: sid_bg,
                thread_id: tid_bg.clone(),
                expected_native_thread_id: "thr_flight".to_owned(),
                target: CodexRollbackTarget::AfterTurn {
                    run_id: RunId::from("run_1"),
                    expected_native_turn_id: Some("t1".to_owned()),
                },
                known_turns: vec![
                    known_turn(
                        &tid_bg,
                        "run_1",
                        1,
                        CodexKnownTurnStatus::Completed,
                        Some("t1"),
                    ),
                    known_turn(
                        &tid_bg,
                        "run_2",
                        2,
                        CodexKnownTurnStatus::Completed,
                        Some("t2"),
                    ),
                ],
                missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
                resume_if_not_loaded: false,
                resume_cwd: None,
                resume_model: None,
                resume_runtime_mode: None,
                resume_developer_instructions: None,
            })
            .await
    });

    // Wait until fake app-server actually entered thread/read.
    for _ in 0..50 {
        if signal_file.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(signal_file.exists(), "rollback did not enter thread/read");

    // Concurrent rollback must be rejected as busy.
    let err = adapter
        .rollback_native_thread(CodexRollbackThreadInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            expected_native_thread_id: "thr_flight".to_owned(),
            target: CodexRollbackTarget::ThreadStart,
            known_turns: vec![],
            missing_known_turns_policy: MissingKnownTurnsPolicy::Reject,
            resume_if_not_loaded: false,
            resume_cwd: None,
            resume_model: None,
            resume_runtime_mode: None,
            resume_developer_instructions: None,
        })
        .await
        .unwrap_err();
    assert!(matches!(err, CodexRevertError::ThreadBusy(_)));

    // Concurrent start_turn must be rejected while rollback is in flight.
    let start_err = adapter
        .start_turn(start_turn_input(&sid, &tid, &RunId::from("run_race")))
        .await
        .unwrap_err();
    assert!(
        matches!(start_err, ProviderAdapterError::TurnStartFailed(ref m) if m.contains("rollback")),
        "unexpected error: {start_err:?}"
    );

    let out = rollback_task.await.unwrap().expect("rollback finished");
    assert!(out.reverted);

    // After rollback completes, start_turn must succeed again.
    adapter
        .start_turn(start_turn_input(&sid, &tid, &RunId::from("run_after")))
        .await
        .expect("start_turn after rollback");
    adapter.close_session(&sid).await.unwrap();
}

#[tokio::test]
async fn shared_rewind_checks_the_exact_native_suffix_before_mutation() {
    let dir = TempDir::new("cgear-codex-boundary");
    let (binary, config_path, rpc_log) = write_fake_revert_codex(
        dir.path(),
        &json!({
            "threadId": "thr_native_1", "historyMode": "paginated", "readStatusType": "idle",
            "turnsPages": [{ "turns": ["t2", "t1"] }, { "turns": ["t2", "t1"] }, { "turns": ["t1"] }, { "turns": ["t1"] }]
        }),
    );
    let adapter = make_adapter(binary, config_path, rpc_log.clone());
    let session_id = SessionId::from("boundary");
    let thread_id = ThreadId::from("app");
    let (tx, _rx) = mpsc::unbounded_channel();
    let native = adapter
        .open_session(open_input(&session_id, &thread_id), tx)
        .await
        .unwrap();
    let mut request = cgear_contracts::ProviderCheckpointRewind {
        retry_unconfirmed: false,
        thread_id,
        session_id: session_id.clone(),
        native_thread_id: native,
        turns: vec![
            (RunId::from("first"), "t1".into()),
            (RunId::from("second"), "wrong".into()),
        ],
    };
    assert!(matches!(
        adapter.rewind_checkpoint(request.clone()).await,
        Err(cgear_contracts::ProviderRewindFailure::Refused(_))
    ));
    assert!(
        !std::fs::read_to_string(&rpc_log)
            .unwrap()
            .contains("thread/revert")
    );
    request.turns[1].1 = "t2".into();
    adapter.rewind_checkpoint(request.clone()).await.unwrap();
    assert!(matches!(
        adapter.rewind_checkpoint(request.clone()).await,
        Err(cgear_contracts::ProviderRewindFailure::Refused(_))
    ));
    request.retry_unconfirmed = true;
    adapter.rewind_checkpoint(request).await.unwrap();
    assert_eq!(
        std::fs::read_to_string(&rpc_log)
            .unwrap()
            .matches("thread/revert")
            .count(),
        1
    );
    adapter.close_session(&session_id).await.unwrap();
}
