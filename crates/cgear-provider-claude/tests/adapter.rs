#![cfg(unix)]
use cgear_contracts::*;
use cgear_provider_claude::ClaudeAdapter;
use std::{fs, os::unix::fs::PermissionsExt, path::PathBuf, time::Duration};
use tokio::{sync::mpsc, time::timeout};
use uuid::Uuid;

struct Lab {
    dir: PathBuf,
    adapter: ClaudeAdapter,
    open: ProviderOpenSessionInput,
    events: mpsc::UnboundedReceiver<ProviderEvent>,
    native: String,
}
impl Drop for Lab {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}
impl Lab {
    async fn new(binary: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("cgear-claude-{}", Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("claude");
        fs::write(&path, binary).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
        let adapter = ClaudeAdapter::new(
            ProviderInstanceId::new("claude"),
            path.display().to_string(),
        );
        let open = ProviderOpenSessionInput {
            session_id: SessionId::generate(),
            thread_id: ThreadId::generate(),
            model_selection: ModelSelection {
                instance_id: adapter.instance_id().clone(),
                model: "sonnet".into(),
                options: vec![],
            },
            runtime_policy: ProviderRuntimePolicy {
                runtime_mode: RuntimeMode::FullAccess,
                max_runtime_mode: Some(RuntimeMode::ApprovalRequired),
                interaction_mode: InteractionMode::Default,
                cwd: Some(dir.display().to_string()),
                env: Default::default(),
            lead_gating: None,
            isolate_external_mcp: false,
            },
            native_thread_id: None,
            extra_mcp_servers: vec![],
            developer_instructions: None,
        };
        let (tx, events) = mpsc::unbounded_channel();
        let native = adapter.open_session(open.clone(), tx).await.unwrap().native_thread_id;
        Self {
            dir,
            adapter,
            open,
            events,
            native,
        }
    }
    fn turn(&self, text: &str) -> ProviderStartTurnInput {
        ProviderStartTurnInput {
            thread_id: self.open.thread_id.clone(),
            session_id: self.open.session_id.clone(),
            run_id: RunId::generate(),
            model_selection: self.open.model_selection.clone(),
            runtime_policy: self.open.runtime_policy.clone(),
            message: ProviderTurnMessage {
                text: text.into(),
                sender_thread_id: None,
                created_by: Actor::User,
                creation_source: CreationSource::Client,
            },
            attachments: vec![],
        }
    }
    async fn next(&mut self) -> ProviderEvent {
        timeout(Duration::from_secs(12), self.events.recv())
            .await
            .expect("event timeout")
            .unwrap()
    }
    async fn respond(
        &self,
        request_id: RequestId,
        native: String,
        decision: Option<ApprovalDecision>,
        answers: Option<serde_json::Value>,
    ) -> Result<(), ProviderAdapterError> {
        self.adapter
            .respond_to_request(ProviderRespondRequestInput {
                session_id: self.open.session_id.clone(),
                request_id,
                native_request_id: Some(native),
                decision,
                feedback: None,
                answers,
            })
            .await
    }
    async fn verify_write(&mut self, approve: bool) {
        self.adapter
            .start_turn(self.turn("Write fixture"))
            .await
            .unwrap();
        let mut answered = false;
        let mut tool_done = false;
        let mut text = String::new();
        loop {
            match self.next().await {
                ProviderEvent::RuntimeRequestOpened {
                    kind,
                    request_id,
                    native_request_id: Some(native),
                    ..
                } => {
                    assert!(!answered);
                    assert_eq!(kind, RuntimeRequestKind::FileChange);
                    let choice = Some(if approve {
                        ApprovalDecision::Accept
                    } else {
                        ApprovalDecision::Decline
                    });
                    assert!(
                        self.respond(request_id.clone(), "wrong".into(), choice, None)
                            .await
                            .is_err()
                    );
                    self.respond(request_id.clone(), native.clone(), choice, None)
                        .await
                        .unwrap();
                    assert!(
                        self.respond(request_id, native, choice, None)
                            .await
                            .is_err()
                    );
                    answered = true;
                }
                ProviderEvent::ToolCallCompleted { status, .. } => {
                    assert_eq!(status == ToolCallStatus::Completed, approve);
                    tool_done = true;
                }
                ProviderEvent::TextDelta { delta, .. } => text.push_str(&delta),
                ProviderEvent::TurnSettled { usage, .. } => {
                    assert!(usage.unwrap().total_tokens > 0);
                    break;
                }
                ProviderEvent::TurnFailed { message, .. } => panic!("{message}"),
                _ => {}
            }
        }
        assert!(answered && tool_done);
        assert_eq!(text, "Echo!");
        assert_eq!(self.dir.join("fixture.txt").exists(), approve);
    }
}
const FAKE: &str = r#"#!/usr/bin/env python3
import json,sys,os
def emit(**v): print(json.dumps(v),flush=True)
if '--no-session-persistence' in sys.argv:
 assert '--strict-mcp-config' in sys.argv
 frame=json.loads(input())
 assert frame['request']=={'subtype':'initialize'}
 data={'models':[{'value':'default'}, {'value':'fixture','displayName':'Test model',
       'supportsEffort':True,'supportedEffortLevels':['max','unknown','max','medium']}],
       'account':{'tokenSource':'none','apiKeySource':'ANTHROPIC_API_KEY'}}
 emit(type='control_response',response={'subtype':'success','request_id':frame['request_id'],'response':data})
 assert sys.stdin.read()==''
 sys.exit(0)
def arg(k): return sys.argv[sys.argv.index(k)+1]
sid=arg('--resume' if '--resume' in sys.argv else '--session-id')
prompt=json.loads(input())['message']['content'][-1]['text']
assert arg('--permission-mode')==('plan' if prompt=='plan' else 'manual')
emit(type='system',subtype='init',session_id=sid)
if prompt=='hold': input()
if prompt=='eof': sys.exit(0)
if prompt=='bad': emit(type='system',session_id='other')
if prompt=='Write fixture':
 data={'file_path':'fixture.txt','content':'proof'}
 emit(type='assistant',message={'content':[{'type':'tool_use','name':'Write','id':'t','input':data}]})
 emit(type='control_request',request_id='a',request={'subtype':'can_use_tool','tool_name':'Write','input':data})
 res=json.loads(input())['response']
 assert res['request_id']=='a'
 ok=res['response']['behavior']=='allow'
 if ok:
  assert res['response']['updatedInput']==data
  open('fixture.txt','w').write('proof')
 emit(type='user',message={'content':[{'type':'tool_result','tool_use_id':'t','is_error':not ok,'content':'result'}]})
if prompt=='plan':
 emit(type='control_request',request_id='q',request={'subtype':'can_use_tool','tool_name':'AskUserQuestion','input':{'questions':[{'header':'Choice','question':'Pick one','options':[{'label':'A','description':'One'}]}]}})
 assert json.loads(input())['response']['response']['updatedInput']['answers']=={'Pick one':'A'}
if prompt=='resume': assert arg('--resume')==open('native').read()
open('native','w').write(sid)
emit(type='stream_event',event={'type':'content_block_start','index':0})
emit(type='stream_event',event={'type':'content_block_delta','index':0,'delta':{'text':'Echo!'}})
emit(type='assistant',message={'content':[{'type':'text','text':'Echo!'}]})
emit(type='result',subtype='success',usage={'input_tokens':4,'output_tokens':7},result='Echo!')
"#;

#[tokio::test]
async fn write_approval_is_scoped_and_stream_deduplicates() {
    for allow in [false, true] {
        Lab::new(FAKE).await.verify_write(allow).await
    }
}
#[tokio::test]
async fn catalog_uses_cli_aliases_and_only_executable_effort_levels() {
    let lab = Lab::new(FAKE).await;
    let models = lab.adapter.list_models().await.unwrap();
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].is_default, Some(true));
    assert!(models[0].options.is_empty());
    assert_eq!(models[1].id, "fixture");
    assert_eq!(models[1].label.as_deref(), Some("Test model"));
    assert_eq!(
        models[1].options[0].values,
        vec![
            ProviderOptionValue::String("max".into()),
            ProviderOptionValue::String("medium".into())
        ]
    );
}

#[tokio::test]
async fn plan_question_resume_after_reopen() {
    let mut lab = Lab::new(FAKE).await;

    let mut turn = lab.turn("plan");
    turn.runtime_policy.interaction_mode = InteractionMode::Plan;
    lab.adapter.start_turn(turn).await.unwrap();
    assert!(matches!(
        lab.next().await,
        ProviderEvent::TurnStarted { .. }
    ));
    let ProviderEvent::RuntimeRequestOpened {
        request_id,
        questions,
        ..
    } = lab.next().await
    else {
        panic!()
    };
    assert_eq!(questions[0].question, "Pick one");
    lab.respond(
        request_id,
        "q".into(),
        None,
        Some(serde_json::json!({"0":"A"})),
    )
    .await
    .unwrap();
    assert!(matches!(lab.next().await, ProviderEvent::TextDelta { .. }));
    let ev = lab.next().await;
    let settled = if matches!(ev, ProviderEvent::UsageUpdated { .. }) {
        lab.next().await
    } else {
        ev
    };
    assert!(matches!(settled, ProviderEvent::TurnSettled { .. }));
    lab.adapter
        .close_session(&lab.open.session_id)
        .await
        .unwrap();
    lab.open.session_id = SessionId::generate();
    lab.open.native_thread_id = Some(lab.native.clone());
    let (tx, rx) = mpsc::unbounded_channel();
    lab.events = rx;
    assert_eq!(
        lab.adapter
            .open_session(lab.open.clone(), tx)
            .await
            .unwrap()
            .native_thread_id,
        lab.native
    );
    lab.adapter.start_turn(lab.turn("resume")).await.unwrap();
    assert!(matches!(
        lab.next().await,
        ProviderEvent::TurnStarted { .. }
    ));
    assert!(matches!(lab.next().await, ProviderEvent::TextDelta { .. }));
    let ev = lab.next().await;
    let settled = if matches!(ev, ProviderEvent::UsageUpdated { .. }) {
        lab.next().await
    } else {
        ev
    };
    assert!(matches!(settled, ProviderEvent::TurnSettled { .. }));
}
#[tokio::test]
async fn interrupt_reaps_child_without_settling_next_run() {
    let mut lab = Lab::new(FAKE).await;
    let held = lab.turn("hold");
    lab.adapter.start_turn(held.clone()).await.unwrap();
    assert!(matches!(
        lab.next().await,
        ProviderEvent::TurnStarted { .. }
    ));
    assert!(lab.adapter.start_turn(lab.turn("busy")).await.is_err());
    let mut stop = ProviderInterruptTurnInput {
        session_id: held.session_id,
        thread_id: held.thread_id,
        run_id: RunId::generate(),
    };
    assert!(lab.adapter.interrupt_turn(stop.clone()).await.is_err());
    stop.run_id = held.run_id;
    lab.adapter.interrupt_turn(stop).await.unwrap();
    for message in ["eof", "bad"] {
        lab.adapter.start_turn(lab.turn(message)).await.unwrap();
        assert!(matches!(
            lab.next().await,
            ProviderEvent::TurnStarted { .. }
        ));
        assert!(matches!(lab.next().await, ProviderEvent::TurnFailed { .. }));
    }
}

#[tokio::test]
#[ignore = "requires the Claude Code CLI and Python, uses only a synthetic loopback model"]
async fn real_cli_loopback_permissions() {
    for allow in [false, true] {
        let mut lab = Lab::new(include_str!("loopback.py")).await;
        let models = lab.adapter.list_models().await.unwrap();
        assert!(models.iter().any(|m| m.id == "sonnet" && m.label.is_some()));
        lab.verify_write(allow).await;
        lab.adapter
            .start_turn(lab.turn("resume-probe"))
            .await
            .unwrap();
        let mut text = String::new();
        loop {
            match lab.next().await {
                ProviderEvent::TextDelta { delta, .. } => text.push_str(&delta),
                ProviderEvent::TurnSettled { .. } => break,
                ProviderEvent::TurnFailed { message, .. } => panic!("{message}"),
                _ => {}
            }
        }
        assert_eq!(text, "Resumed!");
    }
}

#[tokio::test]
async fn mcp_control_checks_inner_errors_and_keeps_credentials_out_of_argv() {
    let fake = r#"#!/usr/bin/env python3
import sys,json,os
assert "fixture-key" not in str(sys.argv)
assert "CGEAR_MCP_BEARER_TOKEN" not in os.environ
assert os.environ["CARGO_BUILD_TARGET_DIR"] == "/tmp/test-workspace-build"
for kind in ("initialize","mcp_set_servers"):
    frame=json.loads(input())
    req=frame["request"]
    assert req["subtype"]==kind
    data={}
    if kind=="mcp_set_servers":
        server=req["servers"]["cgear"]
        assert server["headers"]["Authorization"]=="Bearer fixture-key"
        data={"added":["cgear"],"errors":{"cgear":"fixture-key"} if server["url"].endswith("fail") else {}}
    print(json.dumps({"type":"control_response","response":{"request_id":frame["request_id"],"subtype":"success","response":data}}),flush=True)
assert json.loads(input())["type"]=="user"
print(json.dumps({"type":"result","subtype":"success","result":"ok"}),flush=True)
"#;
    for fail in [true, false] {
        let mut lab = Lab::new(fake).await;
        let mut turn = lab.turn("private prompt");
        turn.runtime_policy.env.insert(
            "CARGO_BUILD_TARGET_DIR".into(),
            "/tmp/test-workspace-build".into(),
        );
        turn.runtime_policy.env.insert(
            "CGEAR_MCP_URL".into(),
            if fail {
                "http://localhost/fail"
            } else {
                "http://localhost/mcp"
            }
            .into(),
        );
        turn.runtime_policy
            .env
            .insert("CGEAR_MCP_BEARER_TOKEN".into(), "fixture-key".into());
        lab.adapter.start_turn(turn).await.unwrap();
        if fail {
            let ProviderEvent::TurnFailed { message, .. } = lab.next().await else {
                panic!("must fail before TurnStarted")
            };
            assert_eq!(
                message,
                "Claude could not connect to configured MCP servers"
            );
        } else {
            assert!(matches!(
                lab.next().await,
                ProviderEvent::TurnStarted { .. }
            ));
            assert!(matches!(lab.next().await, ProviderEvent::TextDelta { .. }));
            assert!(matches!(
                lab.next().await,
                ProviderEvent::TurnSettled { .. }
            ));
        }
    }
}

#[tokio::test]
async fn stored_media_respects_total_page_limit_and_preserves_paths() {
    let fake = r#"#!/usr/bin/env python3
import json
blocks=json.loads(input())["message"]["content"]
assert [b["type"] for b in blocks]==["document","image","text"]
assert blocks[1]["source"]["media_type"]=="image/png"
for name in ("hundred.pdf","one.pdf","invalid.pdf","pixel.jpeg","report.docx"):
    assert name in blocks[2]["text"]
assert "report\\nnext" in blocks[2]["text"]
print(json.dumps({"type":"result","subtype":"success"}),flush=True)
"#;
    let mut lab = Lab::new(fake).await;
    let mut turn = lab.turn("with files");
    let pdf = |n| {
        format!(
            "%PDF-1.4\n<</Type/Catalog>><</Type/Pages/Count {n}/Kids []>>{}\n%%EOF",
            "<</Type/Page>>".repeat(n)
        )
        .into_bytes()
    };
    for (name, mime, content) in [
        ("hundred.pdf", "application/pdf", pdf(100)),
        ("one.pdf", "application/pdf", pdf(1)),
        ("invalid.pdf", "application/pdf", b"unknown".to_vec()),
        (
            "pixel.jpeg",
            "IMAGE/JPEG; q=1",
            b"\x89PNG\r\n\x1a\n".to_vec(),
        ),
        ("report.docx", "application/octet-stream", b"doc".to_vec()),
    ] {
        let path = lab.dir.join(name);
        fs::write(&path, &content).unwrap();
        turn.attachments.push(ChatAttachment {
            id: name.into(),
            name: if name == "report.docx" {
                "report\nnext"
            } else {
                name
            }
            .into(),
            file_path: Some(path.canonicalize().unwrap().to_str().unwrap().into()),
            mime_type: mime.into(),
            data_base64: None,
            size_bytes: Some(content.len() as u64),
        });
    }
    lab.adapter.start_turn(turn.clone()).await.unwrap();
    assert!(matches!(
        lab.next().await,
        ProviderEvent::TurnStarted { .. }
    ));
    assert!(matches!(
        lab.next().await,
        ProviderEvent::TurnSettled { .. }
    ));
    fs::remove_file(lab.dir.join("one.pdf")).unwrap();
    turn.run_id = RunId::generate();
    assert!(lab.adapter.start_turn(turn).await.is_err());
}

#[tokio::test]
async fn emits_subagent_events_and_structured_usage_without_context_tokens() {
    let fake = r#"#!/usr/bin/env python3
import sys, json
assert json.loads(input())["type"] == "user"
print(json.dumps({"type":"system","subtype":"init","parent_tool_use_id":"toolu_parent_1","description":"Investigate bug"}), flush=True)
print(json.dumps({"type":"assistant","parent_tool_use_id":"toolu_parent_1","message":{"content":[{"type":"tool_use","id":"t1","name":"Grep","input":{}},{"type":"text","text":"Checking logs"}]}}), flush=True)
print(json.dumps({"type":"result","parent_tool_use_id":"toolu_parent_1","subtype":"success","result":"Found root cause"}), flush=True)
print(json.dumps({"type":"assistant","message":{"model":"claude-sonnet-4","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":2,"cache_creation_input_tokens":1},"content":[{"type":"text","text":"Done"}]}}), flush=True)
print(json.dumps({"type":"result","subtype":"success","result":"Done","usage":{"input_tokens":12,"output_tokens":7,"cache_read_input_tokens":2,"cache_creation_input_tokens":1},"modelUsage":{"claude-sonnet-4":{"inputTokens":12,"outputTokens":7,"cacheReadInputTokens":2,"cacheCreationInputTokens":1}}}), flush=True)
"#;
    let mut lab = Lab::new(fake).await;
    let caps = lab.adapter.capabilities();
    assert!(caps.subagent_events);
    assert!(caps.structured_usage);
    assert!(!caps.rate_limits);
    assert!(!caps.session_activity);
    assert!(!caps.native_fork_at_turn);
    assert!(!caps.turns.steering_applied_ack);

    lab.adapter.start_turn(lab.turn("run subagent")).await.unwrap();
    let mut subagent_kinds = Vec::new();
    let mut usage_events = Vec::new();
    loop {
        match lab.next().await {
            ProviderEvent::SubagentEvent {
                run_id,
                kind,
                label,
                summary,
                output,
                ..
            } => {
                assert_eq!(run_id, "toolu_parent_1");
                subagent_kinds.push((kind, label, summary, output));
            }
            ProviderEvent::UsageUpdated {
                usage, model_usage, ..
            } => {
                assert_eq!(usage.context_tokens, None);
                usage_events.push((usage, model_usage));
            }
            ProviderEvent::TurnSettled { usage, .. } => {
                assert_eq!(usage.and_then(|u| u.context_tokens), None);
                break;
            }
            ProviderEvent::TurnFailed { message, .. } => panic!("unexpected failure: {message}"),
            _ => {}
        }
    }
    assert_eq!(subagent_kinds.len(), 3);
    assert_eq!(subagent_kinds[0].0, SubagentEventKind::Snapshot);
    assert_eq!(subagent_kinds[0].1.as_deref(), Some("Investigate bug"));
    assert_eq!(subagent_kinds[1].0, SubagentEventKind::Progress);
    assert_eq!(subagent_kinds[1].1.as_deref(), Some("Grep"));
    assert_eq!(subagent_kinds[1].2.as_deref(), Some("Checking logs"));
    assert_eq!(subagent_kinds[2].0, SubagentEventKind::Output);
    assert_eq!(subagent_kinds[2].3.as_deref(), Some("Found root cause"));

    let (final_usage, final_models) = usage_events.last().expect("expected UsageUpdated");
    assert_eq!(final_usage.input_tokens, 12);
    assert_eq!(final_usage.output_tokens, 7);
    assert_eq!(final_usage.context_tokens, None);
    let model_map = final_models.as_ref().expect("expected model_usage");
    assert_eq!(model_map["claude-sonnet-4"].total_tokens, 22);
}

#[tokio::test]
async fn streaming_reuses_the_line_buffer_across_large_and_small_records() {
    let mut lab = Lab::new(r#"#!/usr/bin/env python3
import json,sys
input()
for text in ("a"*70000 + "中", "tail"):
    line = json.dumps({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"text":text}}},ensure_ascii=False)
    sys.stdout.buffer.write(line.encode()+b'\r\n')
sys.stdout.buffer.write(b'{"type":"result","subtype":"success"}')
"#).await;
    lab.adapter.start_turn(lab.turn("stream")).await.unwrap();
    assert!(matches!(
        lab.next().await,
        ProviderEvent::TurnStarted { .. }
    ));
    for expected in [format!("{}中", "a".repeat(70000)), "tail".to_owned()] {
        let ProviderEvent::TextDelta { delta, .. } = lab.next().await else {
            panic!("missing delta")
        };
        assert_eq!(delta, expected);
    }
    assert!(matches!(
        lab.next().await,
        ProviderEvent::TurnSettled { .. }
    ));
}
