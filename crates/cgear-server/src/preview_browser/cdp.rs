//! Minimal Chrome DevTools Protocol (CDP) WebSocket client built on `tokio-tungstenite`.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify, oneshot};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;

pub const MAX_CONSOLE_ENTRIES: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewConsoleEntry {
    pub level: String,
    pub source: String,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_number: Option<u64>,
    pub timestamp_ms: u64,
}

#[derive(Debug, Default)]
pub struct SessionEventState {
    pub console: VecDeque<PreviewConsoleEntry>,
    pub error_count: u64,
    pub last_url: Option<String>,
    pub load_seq: u64,
    pub loading: bool,
    pub destroyed: bool,
    pub block_network: bool,
    pub load_notify: Arc<Notify>,
}

impl SessionEventState {
    pub fn push_console(&mut self, entry: PreviewConsoleEntry) {
        if entry.level == "error" {
            self.error_count = self.error_count.saturating_add(1);
        }
        if self.console.len() >= MAX_CONSOLE_ENTRIES {
            self.console.pop_front();
        }
        self.console.push_back(entry);
    }

    pub fn clear_console(&mut self) {
        self.console.clear();
        self.error_count = 0;
    }
}

type WsSink = futures_util::stream::SplitSink<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    Message,
>;

pub struct CdpClient {
    writer: Arc<Mutex<WsSink>>,
    next_id: Arc<AtomicU64>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>,
    sessions: Arc<Mutex<HashMap<String, Arc<Mutex<SessionEventState>>>>>,
    reader_task: Mutex<Option<JoinHandle<()>>>,
}

impl CdpClient {
    pub async fn connect(ws_url: &str) -> Result<Arc<Self>, String> {
        let (ws_stream, _) = tokio_tungstenite::connect_async(ws_url)
            .await
            .map_err(|err| format!("Failed to connect to Chromium DevTools WS `{ws_url}`: {err}"))?;
        let (writer, mut reader) = ws_stream.split();
        let writer = Arc::new(Mutex::new(writer));
        let next_id = Arc::new(AtomicU64::new(1));
        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let sessions: Arc<Mutex<HashMap<String, Arc<Mutex<SessionEventState>>>>> =
            Arc::new(Mutex::new(HashMap::new()));

        let writer_bg = Arc::clone(&writer);
        let next_id_bg = Arc::clone(&next_id);
        let pending_bg = Arc::clone(&pending);
        let sessions_bg = Arc::clone(&sessions);
        let reader_task = tokio::spawn(async move {
            while let Some(frame) = reader.next().await {
                let text = match frame {
                    Ok(Message::Text(t)) => t,
                    Ok(Message::Close(_)) => break,
                    Ok(_) => continue,
                    Err(_) => break,
                };
                let Ok(value) = serde_json::from_str::<Value>(&text) else {
                    continue;
                };
                if let Some(id) = value.get("id").and_then(Value::as_u64) {
                    let tx = { pending_bg.lock().await.remove(&id) };
                    if let Some(tx) = tx {
                        let result = if let Some(err) = value.get("error") {
                            let msg = err
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("CDP error");
                            let data = err.get("data").and_then(Value::as_str);
                            Err(match data {
                                Some(d) if !d.is_empty() => format!("{msg}: {d}"),
                                _ => msg.to_owned(),
                            })
                        } else {
                            Ok(value.get("result").cloned().unwrap_or_else(|| json!({})))
                        };
                        let _ = tx.send(result);
                    }
                    continue;
                }
                if let Some(method) = value.get("method").and_then(Value::as_str) {
                    handle_cdp_event(&writer_bg, &next_id_bg, &sessions_bg, method, &value).await;
                }
            }
            // Fail all inflight commands if WS disconnects.
            let mut map = pending_bg.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err("Chromium DevTools WebSocket disconnected.".to_owned()));
            }
            let sessions_map = sessions_bg.lock().await;
            for state in sessions_map.values() {
                let mut s = state.lock().await;
                s.destroyed = true;
                s.load_notify.notify_waiters();
            }
        });

        Ok(Arc::new(Self {
            writer,
            next_id,
            pending,
            sessions,
            reader_task: Mutex::new(Some(reader_task)),
        }))
    }

    pub async fn register_session(&self, session_id: &str) -> Arc<Mutex<SessionEventState>> {
        let state = Arc::new(Mutex::new(SessionEventState::default()));
        self.sessions
            .lock()
            .await
            .insert(session_id.to_owned(), Arc::clone(&state));
        state
    }

    pub async fn unregister_session(&self, session_id: &str) {
        self.sessions.lock().await.remove(session_id);
    }

    pub async fn send(
        &self,
        session_id: Option<&str>,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut payload = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        if let Some(sid) = session_id {
            payload["sessionId"] = json!(sid);
        }
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let serialized = payload.to_string();
        let send_res = {
            let mut writer = self.writer.lock().await;
            writer.send(Message::Text(serialized.into())).await
        };
        if let Err(err) = send_res {
            self.pending.lock().await.remove(&id);
            return Err(format!("CDP send failed for `{method}`: {err}"));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(format!("CDP channel closed while waiting for `{method}`.")),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("CDP command `{method}` timed out after {}ms.", timeout.as_millis()))
            }
        }
    }

    pub async fn close(&self) {
        if let Some(mut writer) = self.writer.try_lock().ok() {
            let _ = writer.close().await;
        }
        if let Some(task) = self.reader_task.lock().await.take() {
            task.abort();
        }
    }
}

async fn handle_cdp_event(
    writer: &Arc<Mutex<WsSink>>,
    next_id: &Arc<AtomicU64>,
    sessions: &Arc<Mutex<HashMap<String, Arc<Mutex<SessionEventState>>>>>,
    method: &str,
    msg: &Value,
) {
    let params = msg.get("params").unwrap_or(&Value::Null);
    if method == "Target.detachedFromTarget" {
        if let Some(sid) = params.get("sessionId").and_then(Value::as_str) {
            if let Some(state) = sessions.lock().await.get(sid).cloned() {
                let mut s = state.lock().await;
                s.destroyed = true;
                s.load_notify.notify_waiters();
            }
        }
        return;
    }

    let Some(sid) = msg.get("sessionId").and_then(Value::as_str) else {
        return;
    };
    let Some(state) = sessions.lock().await.get(sid).cloned() else {
        return;
    };

    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    match method {
        "Page.frameNavigated" => {
            let is_main_frame = params
                .pointer("/frame/parentId")
                .is_none_or(Value::is_null);
            if is_main_frame {
                if let Some(url) = params.pointer("/frame/url").and_then(Value::as_str) {
                    let mut s = state.lock().await;
                    s.last_url = Some(url.to_owned());
                }
            }
        }
        "Page.loadEventFired" => {
            let mut s = state.lock().await;
            s.loading = false;
            s.load_seq = s.load_seq.saturating_add(1);
            s.load_notify.notify_waiters();
        }
        "Runtime.consoleAPICalled" => {
            let raw_type = params.get("type").and_then(Value::as_str).unwrap_or("log");
            let level = normalize_console_level(raw_type).to_owned();
            let args = params
                .get("args")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .map(format_remote_object)
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            let call_frame = params.pointer("/stackTrace/callFrames/0");
            let url = call_frame
                .and_then(|f| f.get("url"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let line_number = call_frame
                .and_then(|f| f.get("lineNumber"))
                .and_then(Value::as_u64)
                .map(|n| n + 1);
            let mut s = state.lock().await;
            s.push_console(PreviewConsoleEntry {
                level,
                source: "console".to_owned(),
                text: truncate_text(&args, 4_000),
                url,
                line_number,
                timestamp_ms: now_ms,
            });
        }
        "Runtime.exceptionThrown" => {
            let details = params.get("exceptionDetails").unwrap_or(&Value::Null);
            let text = details
                .pointer("/exception/description")
                .and_then(Value::as_str)
                .or_else(|| details.get("text").and_then(Value::as_str))
                .unwrap_or("Uncaught exception");
            let url = details
                .get("url")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let line_number = details
                .get("lineNumber")
                .and_then(Value::as_u64)
                .map(|n| n + 1);
            let mut s = state.lock().await;
            s.push_console(PreviewConsoleEntry {
                level: "error".to_owned(),
                source: "exception".to_owned(),
                text: truncate_text(text, 4_000),
                url,
                line_number,
                timestamp_ms: now_ms,
            });
        }
        "Fetch.requestPaused" => {
            let block_network = state.lock().await.block_network;
            if !block_network {
                return;
            }
            let Some(request_id) = params.get("requestId").and_then(Value::as_str) else {
                return;
            };
            let url = params
                .pointer("/request/url")
                .and_then(Value::as_str)
                .unwrap_or("");
            let allowed = url.starts_with("data:")
                || url.starts_with("blob:")
                || url == "about:blank";
            let (reply_method, reply_params) = if allowed {
                (
                    "Fetch.continueRequest",
                    json!({ "requestId": request_id }),
                )
            } else {
                state.lock().await.push_console(PreviewConsoleEntry {
                    level: "warning".to_owned(),
                    source: "network".to_owned(),
                    text: format!("Blocked external request during isolated HTML render: {}", truncate_text(url, 240)),
                    url: (!url.is_empty()).then(|| truncate_text(url, 240)),
                    line_number: None,
                    timestamp_ms: now_ms,
                });
                (
                    "Fetch.failRequest",
                    json!({
                        "requestId": request_id,
                        "errorReason": "BlockedByClient",
                    }),
                )
            };
            let id = next_id.fetch_add(1, Ordering::Relaxed);
            let payload = json!({
                "id": id,
                "method": reply_method,
                "sessionId": sid,
                "params": reply_params,
            })
            .to_string();
            let writer_clone = Arc::clone(writer);
            tokio::spawn(async move {
                let mut w = writer_clone.lock().await;
                let _ = w.send(Message::Text(payload.into())).await;
            });
        }
        "Log.entryAdded" => {
            let entry = params.get("entry").unwrap_or(&Value::Null);
            let level = normalize_console_level(
                entry.get("level").and_then(Value::as_str).unwrap_or("info"),
            )
            .to_owned();
            let source = entry
                .get("source")
                .and_then(Value::as_str)
                .unwrap_or("browser")
                .to_owned();
            let text = entry
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let url = entry
                .get("url")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned);
            let line_number = entry.get("lineNumber").and_then(Value::as_u64);
            let mut s = state.lock().await;
            s.push_console(PreviewConsoleEntry {
                level,
                source,
                text: truncate_text(&text, 4_000),
                url,
                line_number,
                timestamp_ms: now_ms,
            });
        }
        _ => {}
    }
}

fn normalize_console_level(raw: &str) -> &'static str {
    match raw.to_ascii_lowercase().as_str() {
        "error" | "assert" => "error",
        "warning" | "warn" => "warning",
        "info" => "info",
        "debug" | "trace" => "debug",
        _ => "log",
    }
}

fn format_remote_object(obj: &Value) -> String {
    if let Some(val) = obj.get("value") {
        return match val {
            Value::String(s) => s.clone(),
            Value::Null => "null".to_owned(),
            other => other.to_string(),
        };
    }
    if let Some(unserializable) = obj.get("unserializableValue").and_then(Value::as_str) {
        return unserializable.to_owned();
    }
    if let Some(desc) = obj.get("description").and_then(Value::as_str) {
        return desc.to_owned();
    }
    obj.get("type")
        .and_then(Value::as_str)
        .unwrap_or("undefined")
        .to_owned()
}

fn truncate_text(raw: &str, max_bytes: usize) -> String {
    if raw.len() <= max_bytes {
        return raw.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !raw.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &raw[..end])
}
