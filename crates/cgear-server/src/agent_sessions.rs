//! Read-only discovery and import of external CLI coding agent sessions
//! (Codex, Claude Code, and Antigravity JSONL transcripts).
//!
//! Aligned with upstream T3 Code (`/tmp/t3code` @ `739704f1`)
//! `AgentSessionScanner.ts` and `AgentSessionImporter.ts`, adapted to C-Gear's
//! `thread_imports` table and `Orchestrator::import_external_session`.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use chrono::{DateTime, SecondsFormat, Utc};
use cgear_contracts::{
    AuthScope, CommandId, CommandReceiptStatus, CreationSource, ExternalAgentProvider,
    ExternalAgentSessionSummary, ImportAgentSessionTarget, ImportAgentSessionsRequest,
    ImportAgentSessionsResponse, ImportedAgentSessionEntry, InteractionMode, IsoDateTime,
    ModelSelection, OrchestrationCommand, ProjectId, ProjectShell,
    ProviderInstanceDescriptor, ProviderInstanceId, RuntimeMode, ScanAgentSessionsResponse,
    SkippedAgentSessionEntry, ThreadId,
};
use cgear_core::orchestrator::thread_import::{
    ExternalSessionImport, ExternalSessionImportOutcome, Message as ImportMessage, Role as ImportRole,
};
use cgear_core::ProjectionStore;
use serde::Deserialize;
use serde_json::Value;

use crate::auth::sha256_hex;
use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};

pub const EXTERNAL_IMPORT_HANDOFF_ID: &str = "cli-import";

const MAX_SCAN_SESSIONS: usize = 200;
const MAX_DISCOVERED_FILES_PER_PROVIDER: usize = 1000;
const MAX_WALK_DEPTH: usize = 5;
const MAX_FILE_READ_BYTES: u64 = 16 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 2 * 1024 * 1024;
const MAX_IMPORT_MESSAGES: usize = 500;
const MAX_MESSAGE_CHARS: usize = 100_000;
const MAX_TITLE_CHARS: usize = 120;

#[derive(Debug, Clone)]
pub struct ScanRoots {
    pub codex: Vec<PathBuf>,
    pub claude: Vec<PathBuf>,
    pub antigravity: Vec<PathBuf>,
}

impl ScanRoots {
    pub fn from_env_and_home() -> Self {
        let home = std::env::var_os("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);

        let codex = if let Some(override_dir) = non_empty_env_path("CGEAR_CODEX_SESSIONS_DIR") {
            vec![override_dir]
        } else if let Some(codex_home) = non_empty_env_path("CODEX_HOME") {
            vec![codex_home.join("sessions")]
        } else {
            home.iter()
                .map(|h| h.join(".codex").join("sessions"))
                .collect()
        };

        let claude = if let Some(override_dir) = non_empty_env_path("CGEAR_CLAUDE_PROJECTS_DIR") {
            vec![override_dir]
        } else if let Some(claude_home) = non_empty_env_path("CLAUDE_CONFIG_DIR") {
            vec![claude_home.join("projects")]
        } else {
            home.iter()
                .map(|h| h.join(".claude").join("projects"))
                .collect()
        };

        let antigravity =
            if let Some(override_dir) = non_empty_env_path("CGEAR_ANTIGRAVITY_BRAIN_DIR") {
                vec![override_dir]
            } else {
                let mut dirs = Vec::new();
                if let Some(ref h) = home {
                    dirs.push(h.join(".gemini").join("antigravity").join("brain"));
                    let t3_agy = h
                        .join(".t3")
                        .join("userdata")
                        .join("providers")
                        .join("antigravity");
                    if let Ok(entries) = fs::read_dir(&t3_agy) {
                        for entry in entries.flatten().take(32) {
                            let brain = entry.path().join("antigravity-acp").join("brain");
                            if brain.is_dir() {
                                dirs.push(brain);
                            }
                        }
                    }
                }
                dirs
            };

        Self {
            codex,
            claude,
            antigravity,
        }
    }

    fn roots_for(&self, provider: ExternalAgentProvider) -> &[PathBuf] {
        match provider {
            ExternalAgentProvider::Codex => &self.codex,
            ExternalAgentProvider::Claude => &self.claude,
            ExternalAgentProvider::Antigravity => &self.antigravity,
        }
    }

    fn all_with_provider(&self) -> Vec<(ExternalAgentProvider, &Path)> {
        let mut out = Vec::new();
        for p in &self.codex {
            out.push((ExternalAgentProvider::Codex, p.as_path()));
        }
        for p in &self.claude {
            out.push((ExternalAgentProvider::Claude, p.as_path()));
        }
        for p in &self.antigravity {
            out.push((ExternalAgentProvider::Antigravity, p.as_path()));
        }
        out
    }

    fn resolve_allowed_source(
        &self,
        raw_path: &str,
        expected_provider: Option<ExternalAgentProvider>,
    ) -> Option<(ExternalAgentProvider, PathBuf)> {
        let candidate = Path::new(raw_path.trim());
        if raw_path.trim().is_empty() || !candidate.is_absolute() {
            return None;
        }
        let canonical = fs::canonicalize(candidate).ok()?;
        if !canonical.is_file() {
            return None;
        }
        let is_jsonl = canonical
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"));
        if !is_jsonl {
            return None;
        }
        for (provider, root) in self.all_with_provider() {
            if let Some(wanted) = expected_provider
                && wanted != provider
            {
                continue;
            }
            let Ok(canonical_root) = fs::canonicalize(root) else {
                continue;
            };
            if canonical.starts_with(&canonical_root) {
                return Some((provider, canonical));
            }
        }
        None
    }
}

fn non_empty_env_path(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

#[derive(Debug, Clone)]
struct ParsedSession {
    provider: ExternalAgentProvider,
    session_id: String,
    title: String,
    cwd: String,
    updated_at: IsoDateTime,
    messages: Vec<ImportMessage>,
    source_path: PathBuf,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanAgentSessionsQuery {
    pub provider: Option<ExternalAgentProvider>,
    pub query: Option<String>,
    pub limit: Option<usize>,
}

fn collect_jsonl_files(root: &Path, out: &mut Vec<(PathBuf, u128)>) {
    if !root.is_dir() {
        return;
    }
    let mut stack = vec![(root.to_path_buf(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        if out.len() >= MAX_DISCOVERED_FILES_PER_PROVIDER {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            if out.len() >= MAX_DISCOVERED_FILES_PER_PROVIDER {
                break;
            }
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            // Skip symlinks to prevent directory loops and escapes outside scan roots.
            if file_type.is_symlink() {
                continue;
            }
            let path = entry.path();
            if file_type.is_dir() {
                if depth < MAX_WALK_DEPTH {
                    stack.push((path, depth + 1));
                }
            } else if file_type.is_file()
                && path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("jsonl"))
            {
                let mtime_ms = entry
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |d| d.as_millis());
                out.push((path, mtime_ms));
            }
        }
    }
}

fn file_mtime_iso(path: &Path) -> IsoDateTime {
    let dt = fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .map(DateTime::<Utc>::from)
        .unwrap_or_else(Utc::now);
    IsoDateTime::new(dt.to_rfc3339_opts(SecondsFormat::Millis, true))
}

fn parse_rfc3339_opt(raw: Option<&str>) -> Option<IsoDateTime> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    DateTime::parse_from_rfc3339(s).ok().map(|dt| {
        IsoDateTime::new(dt.with_timezone(&Utc).to_rfc3339_opts(SecondsFormat::Millis, true))
    })
}

fn update_latest_ts(latest: &mut Option<IsoDateTime>, candidate: Option<IsoDateTime>) {
    let Some(next) = candidate else {
        return;
    };
    let should_replace = match latest {
        None => true,
        Some(current) => match (
            DateTime::parse_from_rfc3339(next.as_str()),
            DateTime::parse_from_rfc3339(current.as_str()),
        ) {
            (Ok(n), Ok(c)) => n > c,
            _ => next.as_str() > current.as_str(),
        },
    };
    if should_replace {
        *latest = Some(next);
    }
}

fn extract_text_from_value(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            let mut parts = Vec::new();
            for item in items {
                if let Some(obj) = item.as_object() {
                    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
                    if matches!(kind, "text" | "input_text" | "output_text" | "")
                        && let Some(text) = obj.get("text").and_then(Value::as_str)
                        && !text.is_empty()
                    {
                        parts.push(text);
                    }
                } else if let Some(text) = item.as_str()
                    && !text.is_empty()
                {
                    parts.push(text);
                }
            }
            parts.join("\n")
        }
        _ => String::new(),
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max_chars).collect();
    out.push('…');
    out
}

fn is_synthetic_codex_user_text(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with("<environment_context>")
        || t.starts_with("<user_instructions>")
        || t.starts_with("<permissions instructions>")
        || t.starts_with("<collaboration_mode>")
        || t.starts_with("# AGENTS.md instructions")
}

fn is_synthetic_claude_user_text(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with("<local-command-caveat>")
        || t.starts_with("<command-name>")
        || t.starts_with("<command-message>")
        || t.starts_with("<local-command-stdout>")
        || t.starts_with("<system-reminder>")
}

fn strip_user_request_tags(text: &str) -> &str {
    let trimmed = text.trim();
    if let Some(rest) = trimmed.strip_prefix("<USER_REQUEST>") {
        if let Some((inner, _)) = rest.split_once("</USER_REQUEST>") {
            return inner.trim();
        }
        return rest.trim();
    }
    trimmed
}

fn derive_title(
    provider: ExternalAgentProvider,
    session_id: &str,
    explicit: Option<&str>,
    messages: &[ImportMessage],
) -> String {
    if let Some(raw) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        let single = raw.lines().find(|l| !l.trim().is_empty()).unwrap_or(raw).trim();
        if !single.is_empty() {
            return truncate_chars(single, MAX_TITLE_CHARS);
        }
    }
    for msg in messages {
        if matches!(msg.role, ImportRole::User) {
            let cleaned = strip_user_request_tags(&msg.text);
            if let Some(line) = cleaned
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty())
            {
                return truncate_chars(line, MAX_TITLE_CHARS);
            }
        }
    }
    let short_id: String = session_id.chars().take(8).collect();
    let label = match provider {
        ExternalAgentProvider::Codex => "Codex",
        ExternalAgentProvider::Claude => "Claude",
        ExternalAgentProvider::Antigravity => "Antigravity",
    };
    format!("{label} session {short_id}")
}

fn extract_uuid_from_filename(path: &Path) -> Option<String> {
    let stem = path.file_stem()?.to_str()?;
    // Look for trailing 36-char UUID (8-4-4-4-12) in Codex rollout filenames.
    let bytes = stem.as_bytes();
    if bytes.len() >= 36 {
        let candidate = &stem[stem.len() - 36..];
        if is_uuid_like(candidate) {
            return Some(candidate.to_owned());
        }
    }
    // Check `<thread_uuid>_<rollout_uuid>` form.
    if bytes.len() >= 73 && bytes[bytes.len() - 37] == b'_' {
        let candidate = &stem[stem.len() - 73..stem.len() - 37];
        if is_uuid_like(candidate) {
            return Some(candidate.to_owned());
        }
    }
    None
}

fn is_uuid_like(s: &str) -> bool {
    let parts: Vec<&str> = s.split('-').collect();
    if parts.len() != 5 {
        return false;
    }
    let lens = [8, 4, 4, 4, 12];
    parts
        .iter()
        .zip(lens)
        .all(|(p, len)| p.len() == len && p.chars().all(|c| c.is_ascii_hexdigit()))
}

fn fallback_session_id(provider: ExternalAgentProvider, path: &Path) -> String {
    if provider == ExternalAgentProvider::Codex
        && let Some(uuid) = extract_uuid_from_filename(path)
    {
        return uuid;
    }
    if provider == ExternalAgentProvider::Antigravity
        && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
        && (stem == "transcript" || stem == "transcript_full")
        && let Some(parent) = path.parent()
    {
        // `.system_generated/logs/transcript.jsonl` -> brain/<conversation-id>
        let mut cursor = Some(parent);
        while let Some(dir) = cursor {
            let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if !matches!(name, "logs" | ".system_generated" | "") {
                return name.to_owned();
            }
            cursor = dir.parent();
        }
    }
    path.file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| "unknown-session".to_owned())
}

fn read_jsonl_bounded<F>(path: &Path, mut on_value: F) -> bool
where
    F: FnMut(Value),
{
    let Ok(file) = File::open(path) else {
        return false;
    };
    let mut reader = BufReader::new(file);
    let mut total_bytes: u64 = 0;
    let mut buf = Vec::with_capacity(4096);
    loop {
        buf.clear();
        let Ok(read) = reader.read_until(b'\n', &mut buf) else {
            break;
        };
        if read == 0 {
            break;
        }
        total_bytes = total_bytes.saturating_add(read as u64);
        if total_bytes > MAX_FILE_READ_BYTES {
            break;
        }
        if buf.len() > MAX_LINE_BYTES {
            continue;
        }
        let Ok(line) = std::str::from_utf8(&buf) else {
            continue;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
            on_value(value);
        }
    }
    true
}

fn cap_messages(messages: Vec<ImportMessage>) -> Vec<ImportMessage> {
    if messages.len() <= MAX_IMPORT_MESSAGES {
        return messages;
    }
    // Keep the first user message (for context) plus the most recent turns.
    let keep_tail = MAX_IMPORT_MESSAGES - 1;
    let tail_start = messages.len() - keep_tail;
    let first_user_idx = messages
        .iter()
        .position(|m| matches!(m.role, ImportRole::User));
    let mut out = Vec::with_capacity(MAX_IMPORT_MESSAGES);
    if let Some(idx) = first_user_idx
        && idx < tail_start
    {
        out.push(messages[idx].clone());
        out.extend(messages.into_iter().skip(tail_start));
    } else {
        let skip = messages.len() - MAX_IMPORT_MESSAGES;
        out.extend(messages.into_iter().skip(skip));
    }
    out
}

fn push_message(
    messages: &mut Vec<ImportMessage>,
    role: ImportRole,
    raw_text: String,
    created_at: IsoDateTime,
) {
    let text = raw_text.trim();
    if text.is_empty() {
        return;
    }
    messages.push(ImportMessage {
        role,
        text: truncate_chars(text, MAX_MESSAGE_CHARS),
        created_at,
    });
}

fn parse_codex_session(path: &Path) -> Option<ParsedSession> {
    let fallback_ts = file_mtime_iso(path);
    let mut session_id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut explicit_title: Option<String> = None;
    let mut latest_ts: Option<IsoDateTime> = None;
    let mut response_messages: Vec<ImportMessage> = Vec::new();
    let mut event_messages: Vec<ImportMessage> = Vec::new();

    let opened = read_jsonl_bounded(path, |value| {
        let line_type = value.get("type").and_then(Value::as_str).unwrap_or("");
        let line_ts = parse_rfc3339_opt(value.get("timestamp").and_then(Value::as_str));
        update_latest_ts(&mut latest_ts, line_ts.clone());

        if cwd.is_none()
            && let Some(top_cwd) = value.get("cwd").and_then(Value::as_str)
            && !top_cwd.trim().is_empty()
        {
            cwd = Some(top_cwd.trim().to_owned());
        }
        if session_id.is_none()
            && let Some(top_sid) = value
                .get("sessionId")
                .or_else(|| value.get("session_id"))
                .and_then(Value::as_str)
            && !top_sid.trim().is_empty()
        {
            session_id = Some(top_sid.trim().to_owned());
        }
        if explicit_title.is_none()
            && let Some(t) = value
                .get("customTitle")
                .or_else(|| value.get("aiTitle"))
                .or_else(|| value.get("title"))
                .and_then(Value::as_str)
            && !t.trim().is_empty()
        {
            explicit_title = Some(t.trim().to_owned());
        }

        let payload = value.get("payload");
        match line_type {
            "session_meta" => {
                if let Some(p) = payload {
                    if session_id.is_none()
                        && let Some(id) = p
                            .get("id")
                            .or_else(|| p.get("session_id"))
                            .and_then(Value::as_str)
                        && !id.trim().is_empty()
                    {
                        session_id = Some(id.trim().to_owned());
                    }
                    if cwd.is_none()
                        && let Some(p_cwd) = p.get("cwd").and_then(Value::as_str)
                        && !p_cwd.trim().is_empty()
                    {
                        cwd = Some(p_cwd.trim().to_owned());
                    }
                    let meta_ts = parse_rfc3339_opt(p.get("timestamp").and_then(Value::as_str));
                    update_latest_ts(&mut latest_ts, meta_ts);
                }
            }
            "turn_context" => {
                if cwd.is_none()
                    && let Some(p_cwd) = payload
                        .and_then(|p| p.get("cwd"))
                        .and_then(Value::as_str)
                    && !p_cwd.trim().is_empty()
                {
                    cwd = Some(p_cwd.trim().to_owned());
                }
            }
            "response_item" => {
                if let Some(p) = payload
                    && p.get("type").and_then(Value::as_str) == Some("message")
                {
                    let role = match p.get("role").and_then(Value::as_str) {
                        Some("user") => Some(ImportRole::User),
                        Some("assistant") => Some(ImportRole::Assistant),
                        _ => None,
                    };
                    if let Some(role) = role {
                        let text = p
                            .get("content")
                            .map(extract_text_from_value)
                            .unwrap_or_default();
                        if !(matches!(role, ImportRole::User) && is_synthetic_codex_user_text(&text))
                        {
                            let ts = line_ts
                                .or_else(|| latest_ts.clone())
                                .unwrap_or_else(|| fallback_ts.clone());
                            push_message(&mut response_messages, role, text, ts);
                        }
                    }
                }
            }
            "event_msg" => {
                if let Some(p) = payload {
                    let event_type = p.get("type").and_then(Value::as_str).unwrap_or("");
                    let role = match event_type {
                        "user_message" => Some(ImportRole::User),
                        "agent_message" => Some(ImportRole::Assistant),
                        _ => None,
                    };
                    if let Some(role) = role
                        && let Some(text) = p.get("message").and_then(Value::as_str)
                        && !(matches!(role, ImportRole::User) && is_synthetic_codex_user_text(text))
                    {
                        let ts = line_ts
                            .or_else(|| latest_ts.clone())
                            .unwrap_or_else(|| fallback_ts.clone());
                        push_message(&mut event_messages, role, text.to_owned(), ts);
                    }
                }
            }
            _ => {}
        }
    });
    if !opened {
        return None;
    }
    let messages = if !response_messages.is_empty() {
        response_messages
    } else {
        event_messages
    };
    if messages.is_empty() {
        return None;
    }
    let resolved_id = session_id.unwrap_or_else(|| fallback_session_id(ExternalAgentProvider::Codex, path));
    let updated_at = latest_ts.unwrap_or(fallback_ts);
    let title = derive_title(
        ExternalAgentProvider::Codex,
        &resolved_id,
        explicit_title.as_deref(),
        &messages,
    );
    Some(ParsedSession {
        provider: ExternalAgentProvider::Codex,
        session_id: resolved_id,
        title,
        cwd: cwd.unwrap_or_default(),
        updated_at,
        messages,
        source_path: path.to_path_buf(),
    })
}

fn parse_claude_session(path: &Path) -> Option<ParsedSession> {
    let fallback_ts = file_mtime_iso(path);
    let mut session_id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut explicit_title: Option<String> = None;
    let mut latest_ts: Option<IsoDateTime> = None;
    let mut messages: Vec<ImportMessage> = Vec::new();

    let opened = read_jsonl_bounded(path, |value| {
        if value.get("isSidechain").and_then(Value::as_bool) == Some(true)
            || value.get("isMeta").and_then(Value::as_bool) == Some(true)
        {
            return;
        }
        let line_ts = parse_rfc3339_opt(value.get("timestamp").and_then(Value::as_str));
        update_latest_ts(&mut latest_ts, line_ts.clone());

        if session_id.is_none()
            && let Some(sid) = value.get("sessionId").and_then(Value::as_str)
            && !sid.trim().is_empty()
        {
            session_id = Some(sid.trim().to_owned());
        }
        if cwd.is_none()
            && let Some(c) = value.get("cwd").and_then(Value::as_str)
            && !c.trim().is_empty()
        {
            cwd = Some(c.trim().to_owned());
        }
        if let Some(t) = value
            .get("customTitle")
            .or_else(|| value.get("aiTitle"))
            .or_else(|| value.get("summary"))
            .and_then(Value::as_str)
            && !t.trim().is_empty()
        {
            explicit_title = Some(t.trim().to_owned());
        }

        let line_type = value.get("type").and_then(Value::as_str).unwrap_or("");
        if line_type != "user" && line_type != "assistant" {
            return;
        }
        let Some(msg) = value.get("message") else {
            return;
        };
        let role = match msg
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or(line_type)
        {
            "user" => ImportRole::User,
            "assistant" => ImportRole::Assistant,
            _ => return,
        };
        let text = msg
            .get("content")
            .map(extract_text_from_value)
            .unwrap_or_default();
        if matches!(role, ImportRole::User) && is_synthetic_claude_user_text(&text) {
            return;
        }
        let ts = line_ts
            .or_else(|| latest_ts.clone())
            .unwrap_or_else(|| fallback_ts.clone());
        push_message(&mut messages, role, text, ts);
    });
    if !opened || messages.is_empty() {
        return None;
    }
    let resolved_id =
        session_id.unwrap_or_else(|| fallback_session_id(ExternalAgentProvider::Claude, path));
    let updated_at = latest_ts.unwrap_or(fallback_ts);
    let title = derive_title(
        ExternalAgentProvider::Claude,
        &resolved_id,
        explicit_title.as_deref(),
        &messages,
    );
    Some(ParsedSession {
        provider: ExternalAgentProvider::Claude,
        session_id: resolved_id,
        title,
        cwd: cwd.unwrap_or_default(),
        updated_at,
        messages,
        source_path: path.to_path_buf(),
    })
}

fn parse_antigravity_session(path: &Path) -> Option<ParsedSession> {
    let fallback_ts = file_mtime_iso(path);
    let mut session_id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut explicit_title: Option<String> = None;
    let mut latest_ts: Option<IsoDateTime> = None;
    let mut messages: Vec<ImportMessage> = Vec::new();

    let opened = read_jsonl_bounded(path, |value| {
        let line_ts = parse_rfc3339_opt(
            value
                .get("timestamp")
                .or_else(|| value.get("created_at"))
                .or_else(|| value.get("createdAt"))
                .and_then(Value::as_str),
        );
        update_latest_ts(&mut latest_ts, line_ts.clone());

        if session_id.is_none()
            && let Some(sid) = value
                .get("conversation_id")
                .or_else(|| value.get("conversationId"))
                .or_else(|| value.get("sessionId"))
                .or_else(|| value.get("session_id"))
                .and_then(Value::as_str)
            && !sid.trim().is_empty()
        {
            session_id = Some(sid.trim().to_owned());
        }
        if cwd.is_none()
            && let Some(c) = value
                .get("cwd")
                .or_else(|| value.get("workspace"))
                .or_else(|| value.get("workspaceRoot"))
                .or_else(|| value.get("projectRoot"))
                .and_then(Value::as_str)
            && !c.trim().is_empty()
        {
            cwd = Some(c.trim().to_owned());
        }
        if explicit_title.is_none()
            && let Some(t) = value
                .get("title")
                .or_else(|| value.get("customTitle"))
                .and_then(Value::as_str)
            && !t.trim().is_empty()
        {
            explicit_title = Some(t.trim().to_owned());
        }

        let role_raw = value
            .get("role")
            .or_else(|| value.get("type"))
            .or_else(|| value.get("author"))
            .or_else(|| value.get("message").and_then(|m| m.get("role")))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let role = match role_raw.as_str() {
            "user" | "human" | "user_input" => ImportRole::User,
            "assistant" | "model" | "agent" | "model_response" | "planner_response" => {
                ImportRole::Assistant
            }
            _ => return,
        };
        let raw_text = value
            .get("text")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or_else(|| value.get("content").map(extract_text_from_value))
            .or_else(|| {
                value
                    .get("message")
                    .and_then(|m| m.get("content").or_else(|| m.get("text")))
                    .map(extract_text_from_value)
            })
            .unwrap_or_default();
        let cleaned = if matches!(role, ImportRole::User) {
            strip_user_request_tags(&raw_text).to_owned()
        } else {
            raw_text
        };
        let ts = line_ts
            .or_else(|| latest_ts.clone())
            .unwrap_or_else(|| fallback_ts.clone());
        push_message(&mut messages, role, cleaned, ts);
    });
    if !opened || messages.is_empty() {
        return None;
    }
    let resolved_id =
        session_id.unwrap_or_else(|| fallback_session_id(ExternalAgentProvider::Antigravity, path));
    let updated_at = latest_ts.unwrap_or(fallback_ts);
    let title = derive_title(
        ExternalAgentProvider::Antigravity,
        &resolved_id,
        explicit_title.as_deref(),
        &messages,
    );
    Some(ParsedSession {
        provider: ExternalAgentProvider::Antigravity,
        session_id: resolved_id,
        title,
        cwd: cwd.unwrap_or_default(),
        updated_at,
        messages,
        source_path: path.to_path_buf(),
    })
}

fn parse_session_file(provider: ExternalAgentProvider, path: &Path) -> Option<ParsedSession> {
    match provider {
        ExternalAgentProvider::Codex => parse_codex_session(path),
        ExternalAgentProvider::Claude => parse_claude_session(path),
        ExternalAgentProvider::Antigravity => parse_antigravity_session(path),
    }
}

fn scan_parsed_sessions(
    roots: &ScanRoots,
    provider_filter: Option<ExternalAgentProvider>,
    limit: usize,
) -> Vec<ParsedSession> {
    let providers: &[ExternalAgentProvider] = match provider_filter {
        Some(ExternalAgentProvider::Codex) => &[ExternalAgentProvider::Codex],
        Some(ExternalAgentProvider::Claude) => &[ExternalAgentProvider::Claude],
        Some(ExternalAgentProvider::Antigravity) => &[ExternalAgentProvider::Antigravity],
        None => &[
            ExternalAgentProvider::Codex,
            ExternalAgentProvider::Claude,
            ExternalAgentProvider::Antigravity,
        ],
    };

    let mut sessions = Vec::new();
    let mut seen_keys = HashSet::<(ExternalAgentProvider, String)>::new();

    for &provider in providers {
        let mut files = Vec::new();
        for root in roots.roots_for(provider) {
            collect_jsonl_files(root, &mut files);
        }
        // Parse newest files first so we don't spend work on ancient history.
        files.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| b.0.cmp(&a.0)));
        let cap_files = files.len().min(limit.saturating_mul(3).max(MAX_SCAN_SESSIONS));
        for (path, _) in files.into_iter().take(cap_files) {
            let Some(parsed) = parse_session_file(provider, &path) else {
                continue;
            };
            if seen_keys.insert((parsed.provider, parsed.session_id.clone())) {
                sessions.push(parsed);
            }
        }
    }

    sessions.sort_by(|a, b| {
        match (
            DateTime::parse_from_rfc3339(b.updated_at.as_str()),
            DateTime::parse_from_rfc3339(a.updated_at.as_str()),
        ) {
            (Ok(bt), Ok(at)) => bt.cmp(&at),
            _ => b.updated_at.as_str().cmp(a.updated_at.as_str()),
        }
        .then_with(|| a.session_id.cmp(&b.session_id))
    });
    sessions.truncate(limit);
    sessions
}

pub fn scan_agent_sessions(
    state: &AppState,
    roots: &ScanRoots,
    provider_filter: Option<ExternalAgentProvider>,
    query: Option<&str>,
    limit: Option<usize>,
) -> anyhow::Result<ScanAgentSessionsResponse> {
    let effective_limit = limit.unwrap_or(MAX_SCAN_SESSIONS).clamp(1, MAX_SCAN_SESSIONS);
    let imported = state
        .orchestrator
        .list_imported_external_sessions(EXTERNAL_IMPORT_HANDOFF_ID)?;

    let mut sessions = scan_parsed_sessions(roots, provider_filter, MAX_SCAN_SESSIONS);
    let needle = query
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    if let Some(ref q) = needle {
        sessions.retain(|s| {
            s.title.to_ascii_lowercase().contains(q)
                || s.cwd.to_ascii_lowercase().contains(q)
                || s.session_id.to_ascii_lowercase().contains(q)
                || s.provider.as_str().contains(q)
        });
    }
    sessions.truncate(effective_limit);

    let out = sessions
        .into_iter()
        .map(|s| {
            let already_imported =
                imported.contains(&(s.provider.source_environment().to_owned(), s.session_id.clone()));
            ExternalAgentSessionSummary {
                session_id: s.session_id,
                provider: s.provider,
                title: s.title,
                cwd: s.cwd,
                updated_at: s.updated_at,
                message_count: s.messages.len() as u64,
                source_path: s.source_path.to_string_lossy().into_owned(),
                already_imported,
            }
        })
        .collect();

    Ok(ScanAgentSessionsResponse { sessions: out })
}

fn normalize_path_key(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches(['/', '\\']);
    if let Ok(canon) = fs::canonicalize(trimmed) {
        return canon.to_string_lossy().trim_end_matches(['/', '\\']).to_owned();
    }
    trimmed.to_owned()
}

fn descriptor_matches_external_provider(
    desc: &ProviderInstanceDescriptor,
    provider: ExternalAgentProvider,
) -> bool {
    let source = provider.as_str();
    let driver_name = serde_json::to_value(desc.driver)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned));
    let driver_matches = driver_name
        .as_deref()
        .is_some_and(|name| name == source || name.strip_suffix("Agent") == Some(source));
    driver_matches || desc.instance_id.as_str() == source
}

fn choose_model_selection(
    provider: ExternalAgentProvider,
    descriptors: &[ProviderInstanceDescriptor],
    project: Option<&ProjectShell>,
) -> ModelSelection {
    let pick_model = |desc: &ProviderInstanceDescriptor| {
        desc.models
            .iter()
            .find(|m| m.is_default == Some(true))
            .or_else(|| desc.models.first())
            .map(|m| m.id.clone())
            .unwrap_or_else(|| "default".to_owned())
    };
    if let Some(desc) = descriptors
        .iter()
        .find(|d| d.enabled && descriptor_matches_external_provider(d, provider))
    {
        return ModelSelection {
            instance_id: desc.instance_id.clone(),
            model: pick_model(desc),
            options: Vec::new(),
        };
    }
    if let Some(sel) = project.and_then(|p| p.default_model_selection.clone()) {
        return sel;
    }
    if let Some(desc) = descriptors.iter().find(|d| d.enabled) {
        return ModelSelection {
            instance_id: desc.instance_id.clone(),
            model: pick_model(desc),
            options: Vec::new(),
        };
    }
    ModelSelection {
        instance_id: ProviderInstanceId::new(provider.as_str()),
        model: "default".to_owned(),
        options: Vec::new(),
    }
}

async fn resolve_project_for_import(
    state: &AppState,
    explicit_project_id: Option<&ProjectId>,
    cwd: &str,
) -> anyhow::Result<Result<ProjectShell, &'static str>> {
    let projects = {
        let db = state.db();
        ProjectionStore::list_projects(db.connection(), false)?
    };

    if let Some(pid) = explicit_project_id {
        if let Some(proj) = projects.into_iter().find(|p| &p.id == pid) {
            return Ok(Ok(proj));
        }
        return Ok(Err("project_not_found"));
    }

    if !cwd.trim().is_empty() {
        let wanted = normalize_path_key(cwd);
        if let Some(proj) = projects
            .into_iter()
            .find(|p| normalize_path_key(&p.workspace_root) == wanted)
        {
            return Ok(Ok(proj));
        }
        let cwd_path = Path::new(cwd.trim());
        if cwd_path.is_dir() {
            let resolved = fs::canonicalize(cwd_path).unwrap_or_else(|_| cwd_path.to_path_buf());
            let title = resolved
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Imported project")
                .to_owned();
            let new_project_id = ProjectId::generate();
            let receipt = state
                .orchestrator
                .dispatch(OrchestrationCommand::ProjectCreate {
                    command_id: CommandId::generate(),
                    project_id: new_project_id.clone(),
                    title,
                    workspace_root: resolved.to_string_lossy().into_owned(),
                    default_model_selection: None,
                })
                .await?;
            if receipt.status == CommandReceiptStatus::Accepted {
                let db = state.db();
                if let Some(created) =
                    ProjectionStore::get_project_shell(db.connection(), &new_project_id)?
                {
                    return Ok(Ok(created));
                }
            }
            return Ok(Err("project_create_failed"));
        }
    }

    Ok(Err("no_matching_project"))
}

fn find_parsed_session(
    roots: &ScanRoots,
    target: &ImportAgentSessionTarget,
) -> Result<ParsedSession, (String, &'static str)> {
    let fallback_id = target
        .session_id
        .clone()
        .or_else(|| target.source_path.clone())
        .unwrap_or_else(|| "unknown".to_owned());

    if let Some(ref raw_path) = target.source_path {
        let Some((provider, resolved_path)) =
            roots.resolve_allowed_source(raw_path, target.provider)
        else {
            return Err((fallback_id, "invalid_source_path"));
        };
        let Some(parsed) = parse_session_file(provider, &resolved_path) else {
            return Err((fallback_id, "empty_or_unreadable_session"));
        };
        return Ok(parsed);
    }

    let Some(wanted_id) = target.session_id.as_deref().map(str::trim).filter(|s| !s.is_empty())
    else {
        return Err((fallback_id, "missing_session_identifier"));
    };

    let all = scan_parsed_sessions(roots, target.provider, MAX_DISCOVERED_FILES_PER_PROVIDER);
    all.into_iter()
        .find(|s| s.session_id == wanted_id)
        .ok_or_else(|| (wanted_id.to_owned(), "session_not_found"))
}

pub fn deterministic_external_thread_id(
    provider: ExternalAgentProvider,
    session_id: &str,
) -> ThreadId {
    let digest = sha256_hex(&format!(
        "{}\n{}\n{}",
        provider.source_environment(),
        session_id,
        EXTERNAL_IMPORT_HANDOFF_ID
    ));
    ThreadId::new(format!("thread:import:{}", &digest[..32]))
}

pub async fn import_agent_sessions(
    state: &AppState,
    roots: &ScanRoots,
    request: ImportAgentSessionsRequest,
    max_runtime_mode: RuntimeMode,
    creation_source: CreationSource,
) -> anyhow::Result<ImportAgentSessionsResponse> {
    let descriptors = state.registry.list_descriptors().await;
    let mut imported = Vec::new();
    let mut skipped = Vec::new();

    for target in request.sessions.into_iter().take(100) {
        let parsed = match find_parsed_session(roots, &target) {
            Ok(session) => session,
            Err((session_id, reason)) => {
                skipped.push(SkippedAgentSessionEntry {
                    session_id,
                    reason: reason.to_owned(),
                });
                continue;
            }
        };

        let project = match resolve_project_for_import(
            state,
            target.project_id.as_ref(),
            &parsed.cwd,
        )
        .await?
        {
            Ok(project) => project,
            Err(reason) => {
                skipped.push(SkippedAgentSessionEntry {
                    session_id: parsed.session_id,
                    reason: reason.to_owned(),
                });
                continue;
            }
        };

        let model_selection = choose_model_selection(parsed.provider, &descriptors, Some(&project));
        let thread_id = deterministic_external_thread_id(parsed.provider, &parsed.session_id);
        let messages = cap_messages(parsed.messages);

        let import_input = ExternalSessionImport {
            source_environment: parsed.provider.source_environment().to_owned(),
            source_thread: parsed.session_id.clone(),
            handoff_id: EXTERNAL_IMPORT_HANDOFF_ID.to_owned(),
            project_id: project.id.clone(),
            title: parsed.title,
            model_selection,
            runtime_mode: max_runtime_mode,
            interaction_mode: InteractionMode::Default,
            creation_source,
            messages,
        };

        match state
            .orchestrator
            .import_external_session(thread_id, import_input)
            .await?
        {
            ExternalSessionImportOutcome::Imported {
                thread_id,
                project_id,
                title,
            } => {
                imported.push(ImportedAgentSessionEntry {
                    session_id: parsed.session_id,
                    thread_id,
                    project_id,
                    title,
                });
            }
            ExternalSessionImportOutcome::Skipped { reason } => {
                skipped.push(SkippedAgentSessionEntry {
                    session_id: parsed.session_id,
                    reason,
                });
            }
        }
    }

    Ok(ImportAgentSessionsResponse { imported, skipped })
}

/// Entry point used by the deferred `cgear_thread_import` MCP tool when importing
/// an external CLI session by `provider` + `sessionId` or `sourcePath`.
pub async fn import_single_external_for_mcp(
    orchestrator: &cgear_core::Orchestrator,
    registry: &cgear_core::ProviderRegistry,
    parent_thread_id: &ThreadId,
    target: ImportAgentSessionTarget,
    title_override: Option<String>,
    runtime_mode_ceiling: RuntimeMode,
) -> Result<serde_json::Value, String> {
    let roots = ScanRoots::from_env_and_home();
    let parsed = find_parsed_session(&roots, &target)
        .map_err(|(id, reason)| format!("Could not load external session `{id}`: {reason}"))?;

    let parent = orchestrator
        .get_thread_shell(parent_thread_id)
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "Caller thread not found".to_owned())?;
    if let Some(ref requested_pid) = target.project_id
        && Some(requested_pid) != parent.project_id.as_ref()
    {
        return Err("External MCP import is restricted to the caller's project".to_owned());
    }
    let Some(project_id) = parent.project_id else {
        return Err("Caller thread has no projectId; bind a project before importing.".to_owned());
    };
    let project = {
        let db = orchestrator
            .db()
            .lock()
            .map_err(|_| "database lock poisoned".to_owned())?;
        ProjectionStore::get_project_shell(db.connection(), &project_id)
            .map_err(|e| e.to_string())?
    };
    let descriptors = registry.list_descriptors().await;
    let model_selection =
        choose_model_selection(parsed.provider, &descriptors, project.as_ref());
    let thread_id = deterministic_external_thread_id(parsed.provider, &parsed.session_id);
    let title = title_override
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or(parsed.title);
    let messages = cap_messages(parsed.messages);
    let message_count = messages.len();

    let outcome = orchestrator
        .import_external_session(
            thread_id.clone(),
            ExternalSessionImport {
                source_environment: parsed.provider.source_environment().to_owned(),
                source_thread: parsed.session_id.clone(),
                handoff_id: EXTERNAL_IMPORT_HANDOFF_ID.to_owned(),
                project_id: project_id.clone(),
                title: title.clone(),
                model_selection,
                runtime_mode: runtime_mode_ceiling,
                interaction_mode: InteractionMode::Default,
                creation_source: CreationSource::Mcp,
                messages,
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    match outcome {
        ExternalSessionImportOutcome::Imported {
            thread_id,
            project_id,
            title,
        } => Ok(serde_json::json!({
            "created": true,
            "skipped": false,
            "sessionId": parsed.session_id,
            "provider": parsed.provider,
            "threadId": thread_id,
            "projectId": project_id,
            "title": title,
            "messageCount": message_count,
        })),
        ExternalSessionImportOutcome::Skipped { reason } => Ok(serde_json::json!({
            "created": false,
            "skipped": true,
            "reason": reason,
            "sessionId": parsed.session_id,
            "provider": parsed.provider,
            "threadId": thread_id,
            "projectId": project_id,
            "title": title,
        })),
    }
}

pub(crate) async fn get_scan_agent_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<ScanAgentSessionsQuery>,
) -> ApiResult<ScanAgentSessionsResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let roots = ScanRoots::from_env_and_home();
    let response = scan_agent_sessions(
        &state,
        &roots,
        query.provider,
        query.query.as_deref(),
        query.limit,
    )
    .map_err(|e| ApiError::internal(e.to_string()))?;
    Ok(Json(response))
}

pub(crate) async fn post_import_agent_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<ImportAgentSessionsRequest>, JsonRejection>,
) -> ApiResult<ImportAgentSessionsResponse> {
    let session = authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(request) = payload.map_err(|err| ApiError::bad_request(err.body_text()))?;
    if request.sessions.is_empty() {
        return Err(ApiError::bad_request(
            "`sessions` must contain at least one session to import.",
        ));
    }
    let roots = ScanRoots::from_env_and_home();
    let response = import_agent_sessions(
        &state,
        &roots,
        request,
        session.max_runtime_mode,
        CreationSource::Client,
    )
    .await
    .map_err(|e| ApiError::internal(e.to_string()))?;
    Ok(Json(response))
}
