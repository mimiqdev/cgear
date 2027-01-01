mod common;

use std::collections::BTreeMap;
use std::fs;
use std::time::Duration;

use cgear_contracts::adapter::{
    ProviderAdapter, ProviderAdapterError, ProviderEvent, ProviderInterruptTurnInput,
    ProviderOpenSessionInput, ProviderRespondRequestInput, ProviderStartTurnInput,
    ProviderSteerTurnInput, ProviderTurnMessage, SessionActivityState,
};
use cgear_contracts::ids::{ProviderInstanceId, RunId, SessionId, ThreadId};
use cgear_contracts::orchestration::{Actor, ApprovalDecision, CreationSource};
use cgear_contracts::permissions::RuntimeMode;
use cgear_provider_acp::{AcpAdapterConfig, AcpProviderAdapter};
use tokio::sync::mpsc;

use common::{
    EXIT_WITH_ACTIVITY_SCRIPT, model_selection, recv_until, runtime_policy, write_fake_acp_script,
};

const GRANDCHILD_HOLDING_STDOUT_SCRIPT: &str = r#"#!/usr/bin/env python3
import json, os, subprocess, sys

pidfile = os.environ["GRANDCHILD_PIDFILE"]

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentCapabilities": {
                    "_meta": {"lody": {"sessionActivity": {"version": 1}}}
                }
            }
        }), flush=True)
    elif method == "session/new":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "gc-sess"}
        }), flush=True)
    elif method == "session/prompt":
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "_lody/session/activity_update",
            "params": {"state": "running", "backgroundTaskCount": 1}
        }), flush=True)
        # Spawn a descendant inheriting stdout so pipe EOF never arrives when the leader exits.
        child = subprocess.Popen(
            ["sleep", "30"],
            stdout=sys.stdout,
            stderr=sys.stderr,
            close_fds=False,
        )
        with open(pidfile, "w") as f:
            f.write(str(child.pid))
        sys.exit(1)
"#;

#[tokio::test]
async fn child_exit_with_grandchild_holding_stdout_fails_prompt_promptly() {
    let (dir, script) =
        write_fake_acp_script("grandchild-stdout", GRANDCHILD_HOLDING_STDOUT_SCRIPT);
    let pidfile = dir.join("grandchild.pid");
    let mut env = BTreeMap::new();
    env.insert(
        "GRANDCHILD_PIDFILE".to_owned(),
        pidfile.to_string_lossy().into_owned(),
    );

    let adapter = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-gc"), script.to_string_lossy())
            .with_env(env),
    );

    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_gc");
    let tid = ThreadId::new("thread_gc");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-gc", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    let start = tokio::time::Instant::now();
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid,
            thread_id: tid,
            run_id: RunId::new("run_gc"),
            model_selection: model_selection("acp-gc", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "crash-with-child".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    let mut saw_failed = false;
    let mut saw_idle = false;
    let mut saw_closed = false;
    while !(saw_failed && saw_idle && saw_closed) {
        let ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("must settle promptly despite grandchild holding stdout")
            .expect("channel open");
        match ev {
            ProviderEvent::TurnFailed { .. } => saw_failed = true,
            ProviderEvent::SessionActivityChanged {
                state: SessionActivityState::Idle,
                background_task_count: 0,
                ..
            } => saw_idle = true,
            ProviderEvent::SessionClosed { .. } => saw_closed = true,
            _ => {}
        }
    }
    assert!(
        start.elapsed() < Duration::from_secs(2),
        "turn failure took too long: {:?}",
        start.elapsed()
    );

    if let Ok(raw_pid) = fs::read_to_string(&pidfile)
        && let Ok(gc_pid) = raw_pid.trim().parse::<i32>()
    {
        tokio::time::sleep(Duration::from_millis(50)).await;
        // Ensure grandchild was killed along with the process group.
        // SAFETY: signal 0 only checks liveness.
        let alive = unsafe { libc::kill(gc_pid, 0) == 0 };
        if alive {
            unsafe {
                libc::kill(gc_pid, libc::SIGKILL);
            }
            panic!("grandchild process {gc_pid} survived leader exit");
        }
    }

    let _ = fs::remove_dir_all(&dir);
}

const AUTO_APPROVE_ONLY_ALLOW_ALWAYS_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys, threading

perm_event = threading.Event()
perm_result = {}

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    if method == "initialize":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"protocolVersion": 1, "agentCapabilities": {}}
        })
    elif method == "session/new":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {"sessionId": "perm-sess"}
        })
    elif method == "session/prompt":
        def run_turn(pid):
            send({
                "jsonrpc": "2.0",
                "id": 42,
                "method": "session/request_permission",
                "params": {
                    "sessionId": "perm-sess",
                    "toolCall": {
                        "toolCallId": "tc-edit-1",
                        "kind": "edit",
                        "title": "Edit file"
                    },
                    "options": [
                        {"optionId": "always_1", "kind": "allow_always", "name": "Always allow"},
                        {"optionId": "reject_1", "kind": "reject_once", "name": "Reject once"}
                    ]
                }
            })
            perm_event.wait(timeout=5)
            send({
                "jsonrpc": "2.0",
                "id": pid,
                "result": {"stopReason": "end_turn"}
            })
        threading.Thread(target=run_turn, args=(req_id,), daemon=True).start()
    elif method is None and req_id == 42:
        perm_result["value"] = msg.get("result")
        perm_event.set()
"#;

#[tokio::test]
async fn auto_accept_edits_does_not_auto_approve_allow_always_only() {
    let (dir, script) =
        write_fake_acp_script("allow-always-only", AUTO_APPROVE_ONLY_ALLOW_ALWAYS_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-perm"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_perm");
    let tid = ThreadId::new("thread_perm");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-perm", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::AutoAcceptEdits),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_perm"),
            model_selection: model_selection("acp-perm", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::AutoAcceptEdits),
            message: ProviderTurnMessage {
                text: "edit".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    // Must surface to the user instead of auto-selecting allow_always.
    let ev = recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::RuntimeRequestOpened { .. })
    })
    .await;
    let req_id = match ev {
        ProviderEvent::RuntimeRequestOpened { request_id, .. } => request_id,
        _ => unreachable!(),
    };
    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: sid.clone(),
            request_id: req_id,
            native_request_id: None,
            decision: Some(ApprovalDecision::Decline),
            feedback: None,
            answers: None,
        })
        .await
        .expect("decline request");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

const STALE_INTERRUPT_AND_LATE_PERM_FAKE_ACP: &str = r#"#!/usr/bin/env python3
import json, sys, threading

lock = threading.Lock()
cancel_count = 0
perm_replies = {}

def send(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")
    params = msg.get("params") or {}
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"protocolVersion": 1, "agentCapabilities": {}}})
    elif method == "session/new":
        send({"jsonrpc": "2.0", "id": req_id, "result": {"sessionId": "int-sess"}})
    elif method == "session/cancel":
        cancel_count += 1
        # Simulate late permission request arriving after cancel begins.
        send({
            "jsonrpc": "2.0",
            "id": 777,
            "method": "session/request_permission",
            "params": {
                "sessionId": "int-sess",
                "toolCall": {"toolCallId": "late-tc", "kind": "read", "title": "late read"},
                "options": [
                    {"optionId": "allow_1", "kind": "allow_once", "name": "Allow"},
                    {"optionId": "reject_1", "kind": "reject_once", "name": "Reject"}
                ]
            }
        })
    elif method == "session/prompt":
        text = params["prompt"][0]["text"]
        if text == "hold":
            def open_perm(pid):
                send({
                    "jsonrpc": "2.0",
                    "id": 555,
                    "method": "session/request_permission",
                    "params": {
                        "sessionId": "int-sess",
                        "toolCall": {"toolCallId": "tc-b", "kind": "execute", "title": "run b"},
                        "options": [
                            {"optionId": "allow_b", "kind": "allow_once", "name": "Allow"},
                            {"optionId": "reject_b", "kind": "reject_once", "name": "Reject"}
                        ]
                    }
                })
                # Wait briefly for reply or settle on demand.
                for _ in range(100):
                    if 555 in perm_replies:
                        break
                    threading.Event().wait(0.02)
                outcome = (perm_replies.get(555) or {}).get("outcome", {}).get("outcome", "none")
                opt = (perm_replies.get(555) or {}).get("outcome", {}).get("optionId", "")
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": f"cancels={cancel_count};perm={outcome}:{opt}"}
                        }
                    }
                })
                send({"jsonrpc": "2.0", "id": pid, "result": {"stopReason": "end_turn"}})
            threading.Thread(target=open_perm, args=(req_id,), daemon=True).start()
        elif text == "check-late":
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "started-late"}
                    }
                }
            })
            # Wait for late perm reply after cancel.
            def wait_late(pid):
                for _ in range(100):
                    if 777 in perm_replies:
                        break
                    threading.Event().wait(0.02)
                outcome = (perm_replies.get(777) or {}).get("outcome", {}).get("outcome", "none")
                send({
                    "jsonrpc": "2.0",
                    "method": "session/update",
                    "params": {
                        "update": {
                            "sessionUpdate": "agent_message_chunk",
                            "content": {"type": "text", "text": f"late_outcome={outcome}"}
                        }
                    }
                })
                send({"jsonrpc": "2.0", "id": pid, "result": {"stopReason": "cancelled"}})
            threading.Thread(target=wait_late, args=(req_id,), daemon=True).start()
    elif method is None and req_id in (555, 777):
        perm_replies[req_id] = msg.get("result")
"#;

#[tokio::test]
async fn stale_interrupt_for_old_run_does_not_cancel_active_run() {
    let (dir, script) =
        write_fake_acp_script("stale-int", STALE_INTERRUPT_AND_LATE_PERM_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-stale-int"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_stale_int");
    let tid = ThreadId::new("thread_stale_int");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-stale-int", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    let active_run = RunId::new("run_b");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: active_run.clone(),
            model_selection: model_selection("acp-stale-int", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "hold".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start run_b");

    let req_id = match recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::RuntimeRequestOpened { .. })
    })
    .await
    {
        ProviderEvent::RuntimeRequestOpened { request_id, .. } => request_id,
        _ => unreachable!(),
    };

    // Stale interrupt for run_a MUST be a no-op.
    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: RunId::new("run_a_stale"),
        })
        .await
        .expect("stale interrupt returns Ok");

    // Active run_b permission must still be pending and answerable.
    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: sid.clone(),
            request_id: req_id,
            native_request_id: None,
            decision: Some(ApprovalDecision::Accept),
            feedback: None,
            answers: None,
        })
        .await
        .expect("run_b pending permission must not have been drained by stale interrupt");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "cancels=0;perm=selected:allow_b")
    })
    .await;
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn permission_request_after_interrupt_is_cancelled_atomically() {
    let (dir, script) =
        write_fake_acp_script("late-perm", STALE_INTERRUPT_AND_LATE_PERM_FAKE_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-late-perm"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_late_perm");
    let tid = ThreadId::new("thread_late_perm");
    let run = RunId::new("run_late");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-late-perm", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::FullAccess),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            model_selection: model_selection("acp-late-perm", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::FullAccess),
            message: ProviderTurnMessage {
                text: "check-late".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "started-late")
    })
    .await;

    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: run,
        })
        .await
        .expect("interrupt turn");

    let mut saw_cancelled_reply = false;
    loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timeout")
            .expect("channel open");
        match ev {
            ProviderEvent::RuntimeRequestOpened { .. } => {
                panic!("late permission request during cancellation must not emit RuntimeRequestOpened");
            }
            ProviderEvent::TextDelta { delta, .. } if delta == "late_outcome=cancelled" => {
                saw_cancelled_reply = true;
            }
            ProviderEvent::TurnSettled { .. } => break,
            _ => {}
        }
    }
    assert!(saw_cancelled_reply);

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

const CONCURRENT_PROMPT_STEER_OVERLAP_ACP: &str = r#"#!/usr/bin/env python3
import json, sys, threading

lock = threading.Lock()
initial_pid = None

def send(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params") or {}
    if m == "initialize":
        send({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "protocolVersion":1,
                "agentCapabilities":{
                    "_meta":{"lody":{"steering":{"version":1,"transport":"prompt","upstreamTurn":"handoff","configPolicy":"apply"}}}
                }
            }
        })
    elif m == "session/new":
        send({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"ov-sess"}})
    elif m == "session/prompt":
        steer_meta = ((params.get("_meta") or {}).get("lody") or {}).get("steer")
        is_steer = isinstance(steer_meta, dict) and bool(steer_meta.get("id"))
        if not is_steer:
            initial_pid = rid
            send({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"initial-ready"}}}})
        else:
            # Complete the initial prompt BEFORE completing the steer prompt.
            def finish_both(ip, sp):
                if ip is not None:
                    send({"jsonrpc":"2.0","id":ip,"result":{"stopReason":"end_turn"}})
                threading.Event().wait(0.05)
                send({"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"steer-tail"}}}})
                send({"jsonrpc":"2.0","id":sp,"result":{"stopReason":"end_turn"}})
            threading.Thread(target=finish_both, args=(initial_pid, rid), daemon=True).start()
"#;

#[tokio::test]
async fn concurrent_prompt_steer_prevents_premature_turn_settlement() {
    let (dir, script) =
        write_fake_acp_script("steer-overlap", CONCURRENT_PROMPT_STEER_OVERLAP_ACP);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-ov"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_ov");
    let tid = ThreadId::new("thread_ov");
    let run = RunId::new("run_ov");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-ov", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            model_selection: model_selection("acp-ov", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "initial".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start turn");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "initial-ready")
    })
    .await;

    adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: run,
            message: ProviderTurnMessage {
                text: "steer".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
        })
        .await
        .expect("prompt steer succeeds");

    let mut saw_steer_tail = false;
    loop {
        let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timeout")
            .expect("channel open");
        match ev {
            ProviderEvent::TextDelta { delta, .. } if delta == "steer-tail" => {
                saw_steer_tail = true;
            }
            ProviderEvent::TurnSettled { .. } => {
                assert!(
                    saw_steer_tail,
                    "TurnSettled must not fire before overlapping prompt-steer completes"
                );
                break;
            }
            _ => {}
        }
    }

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

const USAGE_MERGE_ORDER_ACP: &str = r#"#!/usr/bin/env python3
import json, os, sys

order = os.environ.get("USAGE_ORDER", "lody_first")

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "protocolVersion":1,
                "agentCapabilities":{"_meta":{"lody":{"usage":{"version":1}}}}
            }
        }), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"um-sess"}}), flush=True)
    elif m == "session/prompt":
        lody_ev = {
            "jsonrpc":"2.0",
            "method":"_lody/session/usage_update",
            "params":{
                "usage":{
                    "inputTokens":300,
                    "outputTokens":70,
                    "totalTokens":370
                }
            }
        }
        std_ev = {
            "jsonrpc":"2.0",
            "method":"session/update",
            "params":{
                "update":{
                    "sessionUpdate":"usage_update",
                    "used":4500,
                    "size":128000
                }
            }
        }
        first, second = (lody_ev, std_ev) if order == "lody_first" else (std_ev, lody_ev)
        print(json.dumps(first), flush=True)
        print(json.dumps(second), flush=True)
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;

#[tokio::test]
async fn context_only_usage_merges_with_cumulative_usage_in_both_orders() {
    let (dir, script) = write_fake_acp_script("usage-merge", USAGE_MERGE_ORDER_ACP);
    for order in ["lody_first", "std_first"] {
        let mut env = BTreeMap::new();
        env.insert("USAGE_ORDER".to_owned(), order.to_owned());
        let adapter = AcpProviderAdapter::new(
            AcpAdapterConfig::new(
                ProviderInstanceId::new(format!("acp-um-{order}")),
                script.to_string_lossy(),
            )
            .with_env(env),
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sid = SessionId::new(format!("sess_um_{order}"));
        let tid = ThreadId::new(format!("thread_um_{order}"));
        adapter
            .open_session(
                ProviderOpenSessionInput {
                    session_id: sid.clone(),
                    thread_id: tid.clone(),
                    model_selection: model_selection(&format!("acp-um-{order}"), "default"),
                    runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                    native_thread_id: None,
                    extra_mcp_servers: Vec::new(),
                    developer_instructions: None,
                },
                tx,
            )
            .await
            .expect("open session");

        adapter
            .start_turn(ProviderStartTurnInput {
                session_id: sid.clone(),
                thread_id: tid,
                run_id: RunId::new(format!("run_um_{order}")),
                model_selection: model_selection(&format!("acp-um-{order}"), "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                message: ProviderTurnMessage {
                    text: "measure".to_owned(),
                    sender_thread_id: None,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                },
                attachments: Vec::new(),
            })
            .await
            .expect("start turn");

        let settled = recv_until(&mut rx, Duration::from_secs(5), |ev| {
            matches!(ev, ProviderEvent::TurnSettled { .. })
        })
        .await;
        match settled {
            ProviderEvent::TurnSettled { usage: Some(u), .. } => {
                assert_eq!(u.input_tokens, 300, "order={order}");
                assert_eq!(u.output_tokens, 70, "order={order}");
                assert_eq!(u.total_tokens, 370, "order={order}");
                assert_eq!(u.context_tokens, Some(4500), "order={order}");
            }
            other => panic!("order={order} expected TurnSettled with merged usage, got: {other:?}"),
        }
        adapter.close_session(&sid).await.expect("close session");
    }
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn unexpected_exit_removes_dead_handle_from_sessions_map() {
    let (dir, script) = write_fake_acp_script("evict-dead", EXIT_WITH_ACTIVITY_SCRIPT);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-evict"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_evict");
    let tid = ThreadId::new("thread_evict");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-evict", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::SessionClosed { .. })
    })
    .await;

    // After unexpected exit, the closed handle must have been evicted so starting a turn fails with SessionClosed.
    let err = adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid,
            thread_id: tid,
            run_id: RunId::new("run_after_exit"),
            model_selection: model_selection("acp-evict", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "ping".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect_err("dead session must be evicted from sessions map");
    assert!(
        matches!(err, ProviderAdapterError::SessionClosed(_)),
        "expected SessionClosed, got: {err:?}"
    );

    let _ = fs::remove_dir_all(&dir);
}

const PROMPT_OK_THEN_IMMEDIATE_EXIT_ACP: &str = r#"#!/usr/bin/env python3
import json, os, sys

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        sys.stdout.write(json.dumps({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {"protocolVersion": 1, "agentCapabilities": {}}
        }) + "\n")
        sys.stdout.flush()
    elif m == "session/new":
        sys.stdout.write(json.dumps({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {"sessionId": "fast-exit-sess"}
        }) + "\n")
        sys.stdout.flush()
    elif m == "session/prompt":
        payload = (
            json.dumps({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "done-before-exit"}
                    }
                }
            })
            + "\n"
            + json.dumps({
                "jsonrpc": "2.0",
                "id": rid,
                "result": {"stopReason": "end_turn"}
            })
            + "\n"
        )
        os.write(1, payload.encode("utf-8"))
        os._exit(0)
"#;

#[tokio::test]
async fn prompt_response_immediately_followed_by_exit_settles_as_completed() {
    let (dir, script) =
        write_fake_acp_script("prompt-ok-exit", PROMPT_OK_THEN_IMMEDIATE_EXIT_ACP);

    for iter in 0..10 {
        let instance = format!("acp-fast-exit-{iter}");
        let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
            ProviderInstanceId::new(&instance),
            script.to_string_lossy(),
        ));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sid = SessionId::new(format!("sess_fast_exit_{iter}"));
        let tid = ThreadId::new(format!("thread_fast_exit_{iter}"));
        adapter
            .open_session(
                ProviderOpenSessionInput {
                    session_id: sid.clone(),
                    thread_id: tid.clone(),
                    model_selection: model_selection(&instance, "default"),
                    runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                    native_thread_id: None,
                    extra_mcp_servers: Vec::new(),
                    developer_instructions: None,
                },
                tx,
            )
            .await
            .expect("open session");

        adapter
            .start_turn(ProviderStartTurnInput {
                session_id: sid,
                thread_id: tid,
                run_id: RunId::new(format!("run_fast_exit_{iter}")),
                model_selection: model_selection(&instance, "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                message: ProviderTurnMessage {
                    text: "finish and exit".to_owned(),
                    sender_thread_id: None,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                },
                attachments: Vec::new(),
            })
            .await
            .expect("start turn");

        let mut saw_chunk = false;
        let mut saw_settled = false;
        let mut saw_closed = false;
        while !(saw_settled && saw_closed) {
            let ev = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .expect("timed out waiting for turn settlement and close")
                .expect("channel open");
            match ev {
                ProviderEvent::TextDelta { delta, .. } if delta == "done-before-exit" => {
                    saw_chunk = true;
                }
                ProviderEvent::TurnSettled { .. } => {
                    assert!(
                        saw_chunk,
                        "iter={iter}: preceding chunk must arrive before TurnSettled"
                    );
                    saw_settled = true;
                }
                ProviderEvent::TurnFailed { message, .. } => {
                    panic!(
                        "iter={iter}: valid prompt response followed by exit must settle as Completed, got TurnFailed: {message}"
                    );
                }
                ProviderEvent::SessionClosed { .. } => {
                    saw_closed = true;
                }
                _ => {}
            }
        }
        assert!(saw_chunk, "iter={iter}: missing chunk");
        assert!(saw_settled, "iter={iter}: missing TurnSettled");
    }

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn interrupt_during_pre_prompt_config_prevents_sending_prompt() {
    let script_body = r#"#!/usr/bin/env python3
import json, os, sys, time

flag = os.environ["CONFIG_STARTED_FLAG"]
release = os.environ["CONFIG_RELEASE_FLAG"]
log_path = os.environ["EVENT_LOG"]

def log(s):
    with open(log_path, "a") as f:
        f.write(s + "\n")

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"protocolVersion":1,"agentCapabilities":{}}}), flush=True)
    elif m == "session/new":
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "sessionId":"start-int-1",
                "configOptions":[
                    {"id":"model","category":"model","type":"select","currentValue":"m1","options":[{"value":"m1"},{"value":"m2"}]}
                ]
            }
        }), flush=True)
    elif m == "session/set_config_option":
        log("set_config_option")
        with open(flag, "w") as f:
            f.write("started")
        while not os.path.exists(release):
            time.sleep(0.01)
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "configOptions":[
                    {"id":"model","category":"model","type":"select","currentValue":"m2","options":[{"value":"m1"},{"value":"m2"}]}
                ]
            }
        }), flush=True)
    elif m == "session/prompt":
        log("session/prompt")
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("start-int", script_body);
    let started_flag = dir.join("started");
    let release_flag = dir.join("release");
    let log_path = dir.join("events.log");
    let mut env = BTreeMap::new();
    env.insert(
        "CONFIG_STARTED_FLAG".to_owned(),
        started_flag.to_string_lossy().into_owned(),
    );
    env.insert(
        "CONFIG_RELEASE_FLAG".to_owned(),
        release_flag.to_string_lossy().into_owned(),
    );
    env.insert(
        "EVENT_LOG".to_owned(),
        log_path.to_string_lossy().into_owned(),
    );

    let adapter = std::sync::Arc::new(AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-start-int"), script.to_string_lossy())
            .with_env(env),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_start_int");
    let tid = ThreadId::new("thread_start_int");
    let run = RunId::new("run_start_int");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-start-int", "m1"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open session");

    let adapter_for_turn = std::sync::Arc::clone(&adapter);
    let sid_t = sid.clone();
    let tid_t = tid.clone();
    let run_t = run.clone();
    let cwd_t = dir.to_string_lossy().into_owned();
    let turn_task = tokio::spawn(async move {
        adapter_for_turn
            .start_turn(ProviderStartTurnInput {
                session_id: sid_t,
                thread_id: tid_t,
                run_id: run_t,
                model_selection: model_selection("acp-start-int", "m2"),
                runtime_policy: runtime_policy(&cwd_t, RuntimeMode::Auto),
                message: ProviderTurnMessage {
                    text: "must not send".to_owned(),
                    sender_thread_id: None,
                    created_by: Actor::User,
                    creation_source: CreationSource::Client,
                },
                attachments: Vec::new(),
            })
            .await
    });

    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !started_flag.exists() {
        assert!(tokio::time::Instant::now() < deadline, "config RPC never started");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: run,
        })
        .await
        .expect("interrupt during Starting succeeds");

    fs::write(&release_flag, "go").expect("release config RPC");
    turn_task
        .await
        .expect("join turn task")
        .expect("cancelled start_turn returns Ok");

    let settled = recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;
    assert!(matches!(
        settled,
        ProviderEvent::TurnSettled { summary: Some(ref s), .. } if s == "Interrupted"
    ));

    let logged = fs::read_to_string(&log_path).expect("read log");
    assert!(
        !logged.contains("session/prompt"),
        "session/prompt must never be sent after interrupt during pre-prompt config:\n{logged}"
    );

    adapter.close_session(&sid).await.expect("close session");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn prompt_steer_returns_within_ack_window_so_approval_and_interrupt_proceed() {
    let script_body = r#"#!/usr/bin/env python3
import json, sys, threading

lock = threading.Lock()
primary_pid = None
steer_pid = None
perm_done = threading.Event()

def send(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params") or {}
    if m == "initialize":
        send({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "protocolVersion":1,
                "agentCapabilities":{
                    "_meta":{"lody":{"steering":{"version":1,"transport":"prompt","upstreamTurn":"same","configPolicy":"active"}}}
                }
            }
        })
    elif m == "session/new":
        send({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"deadlock-sess"}})
    elif m == "session/prompt":
        steer_meta = ((params.get("_meta") or {}).get("lody") or {}).get("steer")
        if steer_meta is None:
            primary_pid = rid
            send({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"deadlock-sess","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"running"}}}})
        else:
            steer_pid = rid
            # Intentionally emit NO steer_applied ack and block on a permission request.
            send({
                "jsonrpc":"2.0",
                "id":901,
                "method":"session/request_permission",
                "params":{
                    "sessionId":"deadlock-sess",
                    "toolCall":{"toolCallId":"tc-steer-perm","kind":"execute","title":"run steer cmd"},
                    "options":[
                        {"optionId":"allow_1","kind":"allow_once","name":"Allow"},
                        {"optionId":"reject_1","kind":"reject_once","name":"Reject"}
                    ]
                }
            })
    elif m is None and rid == 901:
        perm_done.set()
        send({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"deadlock-sess","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"perm-answered"}}}})
    elif m == "session/cancel":
        if steer_pid is not None:
            send({"jsonrpc":"2.0","id":steer_pid,"result":{"stopReason":"cancelled"}})
            steer_pid = None
        if primary_pid is not None:
            send({"jsonrpc":"2.0","id":primary_pid,"result":{"stopReason":"cancelled"}})
            primary_pid = None
"#;
    let (dir, script) = write_fake_acp_script("steer-ack-window", script_body);
    let adapter = AcpProviderAdapter::new(
        AcpAdapterConfig::new(ProviderInstanceId::new("acp-ack-win"), script.to_string_lossy())
            .with_prompt_steer_ack_window(Duration::from_millis(120)),
    );
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_ack_win");
    let tid = ThreadId::new("thread_ack_win");
    let run = RunId::new("run_ack_win");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-ack-win", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            model_selection: model_selection("acp-ack-win", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::ApprovalRequired),
            message: ProviderTurnMessage {
                text: "go".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "running")
    })
    .await;

    // Must return within the bounded ACK window even though steer never sent steer_applied and blocks on approval.
    let started = tokio::time::Instant::now();
    tokio::time::timeout(
        Duration::from_secs(2),
        adapter.steer_turn(ProviderSteerTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            message: ProviderTurnMessage {
                text: "steer".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
        }),
    )
    .await
    .expect("steer_turn must unblock within bounded ACK window")
    .expect("steer_turn releases control lane with Ok");
    assert!(started.elapsed() < Duration::from_secs(2));

    // Control lane can now answer the permission request and interrupt the turn.
    let req_id = match recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::RuntimeRequestOpened { .. })
    })
    .await
    {
        ProviderEvent::RuntimeRequestOpened { request_id, .. } => request_id,
        _ => unreachable!(),
    };
    adapter
        .respond_to_request(ProviderRespondRequestInput {
            session_id: sid.clone(),
            request_id: req_id,
            native_request_id: None,
            decision: Some(ApprovalDecision::Accept),
            feedback: None,
            answers: None,
        })
        .await
        .expect("approval succeeds without deadlock");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "perm-answered")
    })
    .await;

    adapter
        .interrupt_turn(ProviderInterruptTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: run,
        })
        .await
        .expect("interrupt succeeds without deadlock");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;

    adapter.close_session(&sid).await.expect("close");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn prompt_steer_cancelled_returns_steer_failed() {
    let script_body = r#"#!/usr/bin/env python3
import json, sys

primary_pid = None
for line in sys.stdin:
    msg = json.loads(line)
    m = msg.get("method")
    rid = msg.get("id")
    params = msg.get("params") or {}
    if m == "initialize":
        print(json.dumps({
            "jsonrpc":"2.0",
            "id":rid,
            "result":{
                "protocolVersion":1,
                "agentCapabilities":{
                    "_meta":{"lody":{"steering":{"version":1,"transport":"prompt","upstreamTurn":"same","configPolicy":"active"}}}
                }
            }
        }), flush=True)
    elif m == "session/new":
        print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"sessionId":"sc-sess"}}), flush=True)
    elif m == "session/prompt":
        steer_meta = ((params.get("_meta") or {}).get("lody") or {}).get("steer")
        if steer_meta is None:
            primary_pid = rid
            print(json.dumps({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sc-sess","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"open"}}}}), flush=True)
        else:
            print(json.dumps({"jsonrpc":"2.0","id":rid,"result":{"stopReason":"cancelled"}}), flush=True)
            if primary_pid is not None:
                print(json.dumps({"jsonrpc":"2.0","id":primary_pid,"result":{"stopReason":"end_turn"}}), flush=True)
"#;
    let (dir, script) = write_fake_acp_script("steer-cancelled", script_body);
    let adapter = AcpProviderAdapter::new(AcpAdapterConfig::new(
        ProviderInstanceId::new("acp-sc"),
        script.to_string_lossy(),
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sid = SessionId::new("sess_sc");
    let tid = ThreadId::new("thread_sc");
    let run = RunId::new("run_sc");
    adapter
        .open_session(
            ProviderOpenSessionInput {
                session_id: sid.clone(),
                thread_id: tid.clone(),
                model_selection: model_selection("acp-sc", "default"),
                runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
                native_thread_id: None,
                extra_mcp_servers: Vec::new(),
                developer_instructions: None,
            },
            tx,
        )
        .await
        .expect("open");
    adapter
        .start_turn(ProviderStartTurnInput {
            session_id: sid.clone(),
            thread_id: tid.clone(),
            run_id: run.clone(),
            model_selection: model_selection("acp-sc", "default"),
            runtime_policy: runtime_policy(&dir.to_string_lossy(), RuntimeMode::Auto),
            message: ProviderTurnMessage {
                text: "go".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: Vec::new(),
        })
        .await
        .expect("start");
    recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TextDelta { delta, .. } if delta == "open")
    })
    .await;

    let err = adapter
        .steer_turn(ProviderSteerTurnInput {
            session_id: sid.clone(),
            thread_id: tid,
            run_id: run,
            message: ProviderTurnMessage {
                text: "nudge".to_owned(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
        })
        .await
        .expect_err("cancelled steering prompt must return SteerFailed");
    assert!(
        matches!(err, ProviderAdapterError::SteerFailed(ref m) if m.contains("cancelled")),
        "unexpected error: {err:?}"
    );
    let settled = recv_until(&mut rx, Duration::from_secs(5), |ev| {
        matches!(ev, ProviderEvent::TurnSettled { .. })
    })
    .await;
    assert!(
        matches!(settled, ProviderEvent::TurnSettled { summary: None, .. }),
        "primary turn must settle as Completed (not Interrupted) when only steering prompt was cancelled: {settled:?}"
    );

    adapter.close_session(&sid).await.expect("close");
    let _ = fs::remove_dir_all(&dir);
}
