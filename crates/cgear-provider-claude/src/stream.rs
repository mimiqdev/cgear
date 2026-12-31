use super::*;
use std::collections::HashSet;
type Outcome = Result<Option<Reply>, String>;
struct Pending {
    native: String,
    input: Value,
    questions: Vec<UserInputQuestion>,
}
pub(super) struct Stream {
    pub input: ProviderStartTurnInput,
    pub initialized: bool,
    is_lead: bool,
    events: Events,
    pending: HashMap<RequestId, Pending>,
    seen_requests: HashSet<String>,
    tools: HashMap<String, TurnItemId>,
    blocks: HashMap<u64, TurnItemId>,
    emitted: HashSet<u64>,
    text: bool,
    result: Option<Value>,
}
pub(super) async fn write(stdin: &mut ChildStdin, value: Value) -> Result<(), String> {
    let mut buf = value.to_string().into_bytes();
    buf.push(b'\n');
    timeout(Duration::from_secs(10), stdin.write_all(&buf))
        .await
        .map_err(|_| "Claude input timed out".to_string())?
        .map_err(|e| e.to_string())
}

impl Stream {
    pub fn new(input: ProviderStartTurnInput, events: Events, is_lead: bool) -> Self {
        Self {
            input,
            events,
            initialized: false,
            is_lead,
            pending: HashMap::new(),
            seen_requests: HashSet::new(),
            tools: HashMap::new(),
            blocks: HashMap::new(),
            emitted: HashSet::new(),
            text: false,
            result: None,
        }
    }
    fn ids(&self) -> (ThreadId, RunId) {
        (self.input.thread_id.clone(), self.input.run_id.clone())
    }
    fn emit(&self, event: ProviderEvent) {
        let _ = self.events.send(event);
    }
    pub async fn run(
        &mut self,
        child: &mut Child,
        stdin: &mut ChildStdin,
        mut actions: mpsc::UnboundedReceiver<Action>,
        body: Value,
        native: &str,
        servers: serde_json::Map<String, Value>,
    ) -> Outcome {
        let mut lines = BufReader::with_capacity(64 * 1024, child.stdout.take().unwrap()).lines();
        tokio::select! {
            result = timeout(Duration::from_secs(30), mcp::configure(stdin, &mut lines, servers)) =>
                result.map_err(|_| "Claude MCP setup timed out")??,
            action = actions.recv() => return match action {
                Some(Action::Stop(reply)) => Ok(Some(reply)),
                _ => Err("Claude session closed during MCP setup".into()),
            },
            _ = self.events.closed() => return Err("Claude event receiver closed".into()),
        }
        write(stdin, body).await?;
        let (thread_id, run_id) = self.ids();
        self.emit(ProviderEvent::TurnStarted {
            thread_id,
            run_id,
            native_turn_id: None,
            started_at: IsoDateTime::now(),
        });
        let mut reader = lines.into_inner();
        let mut line_buf = String::with_capacity(4096);
        loop {
            line_buf.clear();
            tokio::select! {
                biased;
                action=actions.recv()=>match action{
                    Some(Action::Stop(reply))=>return Ok(Some(reply)),
                    Some(Action::Respond(i,reply))=>{
                        let res=self.respond(stdin,i).await;
                        let _=reply.send(res.map_err(Error::RequestResponseFailed));
                    }
                    None=>return Err("Claude session closed".into()),
                },
                _ = self.events.closed() => return Err("Claude event receiver closed".into()),
                read=reader.read_line(&mut line_buf)=>{
                    let n=read.map_err(|e|e.to_string())?;
                    if n==0 { return Err("Claude exited before a result".into()); }
                    if self.handle_line(&line_buf, native, stdin).await? { return Ok(None); }
                }
            }
        }
    }
    async fn handle_line(
        &mut self,
        line: &str,
        native: &str,
        stdin: &mut ChildStdin,
    ) -> Result<bool, String> {
        if line.trim().is_empty() {
            return Ok(false);
        }
        let frame: Value = serde_json::from_str(line).map_err(|_| "Invalid Claude stream frame")?;
        if let Some(id) = frame["session_id"].as_str()
            && id != native
        {
            return Err("Claude session mismatch".into());
        }
        if frame["parent_tool_use_id"].is_string() && frame["type"] != "control_request" {
            return Ok(false);
        }
        match frame["type"].as_str() {
            Some("system") if frame["subtype"] == "init" => self.initialized = true,
            Some("system") if frame["subtype"] == "compact_boundary" => {
                let (thread_id, run_id) = self.ids();
                self.emit(ProviderEvent::ContextCompacted {
                    session_id: self.input.session_id.clone(),
                    thread_id,
                    run_id: Some(run_id),
                    reason: Some("compact_boundary".into()),
                    compacted_at: IsoDateTime::now(),
                });
            }
            Some("stream_event") if frame["event"]["type"] == "message_start" => {
                self.blocks.clear();
                self.emitted.clear();
            }
            Some("stream_event") => self.delta(&frame["event"]),
            Some("assistant") if frame["error"].is_string() => return Err(failure(&frame)),
            Some("assistant") => self.assistant(&frame["message"]),
            Some("user") => self.tool_results(&frame["message"]),
            Some("control_request") => self.permission(&frame, stdin).await?,
            Some("control_cancel_request") => {
                self.pending.retain(|_, p| frame["request_id"] != p.native)
            }
            Some("result") => {
                if frame["is_error"] == true || frame["subtype"] != "success" {
                    return Err(failure(&frame));
                }
                if !self.text
                    && let Some(t) = frame["result"].as_str()
                {
                    self.append(0, t, false);
                }
                self.result = Some(frame);
                return Ok(true);
            }
            _ => {}
        }
        Ok(false)
    }
    fn append(&mut self, index: u64, text: &str, reasoning: bool) {
        if text.is_empty() {
            return;
        }
        let (thread_id, run_id) = self.ids();
        self.emitted.insert(index);
        let item_id = self
            .blocks
            .entry(index)
            .or_insert_with(TurnItemId::generate)
            .clone();
        let delta = text.to_owned();
        if reasoning {
            self.emit(ProviderEvent::ReasoningDelta {
                thread_id,
                run_id,
                item_id,
                delta,
            });
        } else {
            self.text = true;
            self.emit(ProviderEvent::TextDelta {
                thread_id,
                run_id,
                item_id,
                delta,
            });
        }
    }
    fn delta(&mut self, event: &Value) {
        let Some(index) = event["index"].as_u64() else {
            return;
        };
        if event["type"] == "content_block_start" {
            self.blocks.remove(&index);
            self.emitted.remove(&index);
        }
        if event["type"] == "content_block_delta" {
            let d = &event["delta"];
            if let Some(t) = d["text"].as_str() {
                self.append(index, t, false);
            }
            if let Some(t) = d["thinking"].as_str() {
                self.append(index, t, true);
            }
        }
    }
    fn assistant(&mut self, msg: &Value) {
        for (i, b) in msg["content"].as_array().into_iter().flatten().enumerate() {
            let idx = i as u64;
            match b["type"].as_str() {
                Some("tool_use") => {
                    let Some(id) = b["id"].as_str() else { continue };
                    if self.tools.contains_key(id) {
                        continue;
                    }
                    let item_id = TurnItemId::generate();
                    self.tools.insert(id.into(), item_id.clone());
                    let (thread_id, run_id) = self.ids();
                    self.emit(ProviderEvent::ToolCallStarted {
                        thread_id,
                        run_id,
                        item_id,
                        native_item_id: Some(id.into()),
                        tool_name: b["name"].as_str().unwrap_or("Tool").into(),
                        input: b["input"].clone(),
                        started_at: IsoDateTime::now(),
                    });
                }
                Some("text" | "thinking") if !self.emitted.contains(&idx) => {
                    let thinking = b["type"] == "thinking";
                    self.append(
                        idx,
                        b[if thinking { "thinking" } else { "text" }]
                            .as_str()
                            .unwrap_or(""),
                        thinking,
                    );
                }
                _ => {}
            }
        }
    }
    fn complete_tool(&self, item_id: TurnItemId, status: ToolCallStatus, output: Option<Value>) {
        let (thread_id, run_id) = self.ids();
        self.emit(ProviderEvent::ToolCallCompleted {
            thread_id,
            run_id,
            item_id,
            status,
            output,
            exit_code: None,
            completed_at: IsoDateTime::now(),
        });
    }
    fn tool_results(&mut self, msg: &Value) {
        for b in msg["content"].as_array().into_iter().flatten() {
            if b["type"] == "tool_result"
                && let Some(id) = b["tool_use_id"].as_str()
                && let Some(item) = self.tools.remove(id)
            {
                self.complete_tool(
                    item,
                    if b["is_error"] == true {
                        ToolCallStatus::Failed
                    } else {
                        ToolCallStatus::Completed
                    },
                    Some(b["content"].clone()),
                );
            }
        }
    }
    async fn permission(
        &mut self,
        frame: &Value,
        stdin: &mut ChildStdin,
    ) -> Result<(), String> {
        let req = &frame["request"];
        let native = frame["request_id"]
            .as_str()
            .ok_or("Missing Claude request ID")?
            .to_string();
        if req["subtype"] != "can_use_tool" {
            return Err("Unsupported Claude control request".into());
        }
        if !self.seen_requests.insert(native.clone()) {
            return Ok(());
        }
        let name = req["tool_name"].as_str().ok_or("Missing Claude tool")?;
        if self.is_lead
            && !matches!(name, "Read" | "Grep" | "Glob" | "AskUserQuestion")
            && !name.starts_with("mcp__cgear__")
        {
            write(
                stdin,
                json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": native,
                        "response": {
                            "behavior": "deny",
                            "message": format!("Topic Lead is restricted to read-only coordination mode; tool `{name}` is blocked.")
                        }
                    }
                }),
            )
            .await?;
            return Ok(());
        }
        let input = req["input"].clone();
        let mut questions = vec![];
        let kind = match name {
            "Bash" => RuntimeRequestKind::Command,
            "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => RuntimeRequestKind::FileChange,
            "Read" => RuntimeRequestKind::FileRead,
            "AskUserQuestion" => {
                for (index, q) in input["questions"]
                    .as_array()
                    .ok_or("Missing Claude questions")?
                    .iter()
                    .enumerate()
                {
                    questions.push(UserInputQuestion {
                        id: index.to_string(),
                        header: q["header"].as_str().unwrap_or("").into(),
                        question: q["question"].as_str().ok_or("Missing question")?.into(),
                        options: serde_json::from_value(q["options"].clone())
                            .map_err(|_| "Invalid Claude options")?,
                        allow_custom_answer: Some(true),
                        multi_select: q["multiSelect"] == true,
                        is_secret: None,
                    });
                }
                if questions.is_empty() {
                    return Err("Empty Claude question list".into());
                }
                RuntimeRequestKind::UserInput
            }
            _ => RuntimeRequestKind::Permission,
        };
        let request_id = RequestId::generate();
        self.pending.insert(
            request_id.clone(),
            Pending {
                native: native.clone(),
                input: input.clone(),
                questions: questions.clone(),
            },
        );
        let (thread_id, run_id) = self.ids();
        self.emit(ProviderEvent::RuntimeRequestOpened {
            thread_id,
            run_id,
            request_id,
            native_request_id: Some(native),
            kind,
            prompt: req["description"].as_str().map(str::to_owned),
            reason: None,
            tool_name: Some(name.into()),
            input: Some(input),
            questions,
            created_at: IsoDateTime::now(),
        });
        Ok(())
    }
    async fn respond(
        &mut self,
        stdin: &mut ChildStdin,
        i: ProviderRespondRequestInput,
    ) -> Result<(), String> {
        let p = self
            .pending
            .get(&i.request_id)
            .ok_or("Unknown Claude request")?;
        if i.native_request_id
            .as_ref()
            .is_some_and(|id| id != &p.native)
        {
            return Err("Claude request ID mismatch".into());
        }
        let response = if matches!(
            i.decision,
            Some(ApprovalDecision::Decline | ApprovalDecision::Cancel)
        ) {
            json!({"behavior":"deny","message":i.feedback.as_deref().unwrap_or("Denied by user")})
        } else if !p.questions.is_empty() {
            let values = i
                .answers
                .as_ref()
                .and_then(Value::as_object)
                .ok_or("Missing answers")?;
            let mut answers = json!({});
            for q in &p.questions {
                let v = values.get(&q.id).ok_or("Incomplete answers")?;
                let answer = if let Some(list) = v.as_array() {
                    list.iter()
                        .map(Value::as_str)
                        .collect::<Option<Vec<_>>>()
                        .ok_or("Invalid choice")?
                        .join(", ")
                } else {
                    v.as_str().ok_or("Invalid answer")?.to_string()
                };
                answers[&q.question] = json!(answer);
            }
            let mut updated = p.input.clone();
            updated["answers"] = answers;
            json!({"behavior":"allow","updatedInput":updated})
        } else if matches!(
            i.decision,
            Some(
                ApprovalDecision::Accept
                    | ApprovalDecision::AcceptForSession
                    | ApprovalDecision::AcceptAlways
            )
        ) {
            json!({"behavior":"allow","updatedInput":p.input})
        } else {
            return Err("Missing Claude approval decision".into());
        };
        write(stdin,json!({"type":"control_response","response":{"subtype":"success","request_id":p.native,"response":response}})).await?;
        self.pending.remove(&i.request_id);
        Ok(())
    }
    pub fn finish(mut self, result: Outcome) {
        for (_, id) in std::mem::take(&mut self.tools) {
            self.complete_tool(
                id,
                if matches!(result, Ok(Some(_))) {
                    ToolCallStatus::Cancelled
                } else {
                    ToolCallStatus::Failed
                },
                None,
            );
        }
        let (thread_id, run_id) = self.ids();
        match result {
            Ok(Some(reply)) => {
                let _ = reply.send(Ok(()));
            }
            Ok(None) => {
                let usage = self.result.as_ref().and_then(|r| r.get("usage")).map(|v| {
                    let get = |k: &str| v[k].as_u64().unwrap_or(0);
                    let input_tokens = get("input_tokens");
                    let output_tokens = get("output_tokens");
                    let cache_read_tokens = get("cache_read_input_tokens");
                    let cache_write_tokens = get("cache_creation_input_tokens");
                    TokenUsage {
                        input_tokens,
                        output_tokens,
                        cache_read_tokens,
                        cache_write_tokens,
                        total_tokens: [
                            input_tokens,
                            output_tokens,
                            cache_read_tokens,
                            cache_write_tokens,
                        ]
                        .into_iter()
                        .fold(0u64, u64::saturating_add),
                        context_tokens: None,
                    }
                });
                self.emit(ProviderEvent::TurnSettled {
                    thread_id,
                    run_id,
                    native_turn_id: None,
                    summary: None,
                    usage,
                    completed_at: IsoDateTime::now(),
                });
            }
            Err(message) => self.emit(ProviderEvent::TurnFailed {
                thread_id,
                run_id,
                native_turn_id: None,
                message,
                code: Some("claude_error".into()),
                retryable: false,
                failed_at: IsoDateTime::now(),
            }),
        }
    }
}

// An API error body may contain private request data. Keep only the category.
fn failure(frame: &Value) -> String {
    match (frame["api_error_status"].as_u64(), frame["error"].as_str()) {
        (Some(401 | 403), _) | (_, Some("authentication_failed")) => {
            "Claude authentication required. Check the host CLI login."
        }
        (Some(429), _) | (_, Some("rate_limit")) => "Claude rate limit reached.",
        (_, Some("billing_error")) => "Claude billing error.",
        (_, Some("invalid_request")) => {
            "Claude rejected the request. Check the model and attachments."
        }
        _ => "Claude turn failed. Check the CLI configuration and selected model.",
    }
    .into()
}
