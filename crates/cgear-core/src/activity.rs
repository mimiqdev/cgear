use anyhow::Result;
use cgear_contracts::{RunId, ThreadActivityKind, ThreadId, ThreadStatus, ToolCallStatus, TurnItem};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

const COMMAND_INPUT_KEYS: &[&str] = &["command", "CommandLine", "cmd", "script"];
const EDIT_INPUT_KEYS: &[&str] = &["Edits", "Replacement", "Content", "edits"];
const MAX_UNWRAP_DEPTH: usize = 3;

const SHELL_BINARIES: &[&str] = &["bash", "sh", "zsh", "dash", "ash", "ksh", "fish"];

const SHELL_PREP_COMMANDS: &[&str] = &[
    "cd", "export", "source", ".", "unset", "alias", "umask", "ulimit", "pushd", "popd", "set",
    "true", "false", ":", "test", "[",
];

const SHELL_BANNER_COMMANDS: &[&str] = &["echo", "printf"];

const SHELL_WRAPPER_COMMANDS: &[&str] = &[
    "env", "sudo", "doas", "timeout", "time", "nice", "nohup", "command", "exec", "setsid",
    "stdbuf", "ionice",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SegmentSep {
    None,
    Chain,
    Pipe,
}

#[derive(Debug, Clone)]
struct ShellSegment {
    tokens: Vec<String>,
    sep: SegmentSep,
}

fn extract_raw_command(tool_name: &str, input: &Value) -> Option<String> {
    if let Some(obj) = input.as_object() {
        for key in COMMAND_INPUT_KEYS {
            if let Some(val) = obj.get(*key).and_then(Value::as_str) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_owned());
                }
            }
        }
    }
    let trimmed = tool_name.trim();
    if is_raw_command_tool_name(trimmed) {
        Some(trimmed.to_owned())
    } else {
        None
    }
}

fn is_raw_command_tool_name(tool_name: &str) -> bool {
    if tool_name.is_empty() {
        return false;
    }
    if tool_name.contains('\n') || tool_name.contains('\r') {
        return true;
    }
    if !tool_name.chars().any(char::is_whitespace) {
        return false;
    }
    let lower = tool_name.to_ascii_lowercase();
    if lower.starts_with("file ") || lower.starts_with("mcp tool ") {
        return false;
    }
    if tool_name
        .chars()
        .any(|c| matches!(c, '|' | '&' | ';' | '<' | '>' | '`' | '$' | '"' | '\'' | '='))
    {
        return true;
    }
    if tool_name.contains(" -") {
        return true;
    }
    let first = tool_name.split_whitespace().next().unwrap_or("");
    let base = executable_basename(first);
    is_known_command_name(&base)
}

fn is_known_command_name(base: &str) -> bool {
    SHELL_BINARIES.contains(&base)
        || SHELL_PREP_COMMANDS.contains(&base)
        || SHELL_BANNER_COMMANDS.contains(&base)
        || SHELL_WRAPPER_COMMANDS.contains(&base)
        || matches!(base, "ls" | "sed" | "awk" | "curl" | "wget" | "sqlite3" | "nsh" | "mkdir" | "rm" | "cp" | "mv" | "chmod")
        || classify_executable(base).is_some()
        || matches!(base, "uv" | "poetry" | "pipenv" | "conda" | "pdm" | "hatch")
}

/// Bounded quote-aware shell tokenizer that splits commands into segments separated by
/// pipes (`|`) or chains (`&&`, `||`, `;`, `\n`) without executing anything.
fn tokenize_shell_segments(command: &str) -> Vec<ShellSegment> {
    let mut segments = Vec::new();
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut has_token = false;

    let bytes = command.as_bytes();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;

    let flush_token = |tokens: &mut Vec<String>, current: &mut String, has_token: &mut bool| {
        if *has_token {
            tokens.push(std::mem::take(current));
            *has_token = false;
        }
    };

    let flush_segment = |segments: &mut Vec<ShellSegment>,
                         tokens: &mut Vec<String>,
                         current: &mut String,
                         has_token: &mut bool,
                         sep: SegmentSep| {
        flush_token(tokens, current, has_token);
        if !tokens.is_empty() {
            segments.push(ShellSegment {
                tokens: std::mem::take(tokens),
                sep,
            });
        }
    };

    while i < bytes.len() {
        let b = bytes[i];
        if in_single {
            if b == b'\'' {
                in_single = false;
            } else {
                // Safe UTF-8 copy by decoding one char from `&command[i..]`.
                let ch = command[i..].chars().next().unwrap();
                current.push(ch);
                i += ch.len_utf8();
                continue;
            }
            i += 1;
            continue;
        }

        if in_double {
            if b == b'\\' && i + 1 < bytes.len() {
                let next = bytes[i + 1];
                if matches!(next, b'"' | b'\\' | b'$' | b'`') {
                    current.push(next as char);
                    i += 2;
                    continue;
                }
                if next == b'\n' {
                    i += 2;
                    continue;
                }
            }
            if b == b'"' {
                in_double = false;
                i += 1;
                continue;
            }
            let ch = command[i..].chars().next().unwrap();
            current.push(ch);
            i += ch.len_utf8();
            continue;
        }

        // Unquoted context
        if b == b'\\' && i + 1 < bytes.len() {
            let next = command[i + 1..].chars().next().unwrap();
            if next == '\n' {
                i += 1 + next.len_utf8();
                continue;
            }
            current.push(next);
            has_token = true;
            i += 1 + next.len_utf8();
            continue;
        }
        if b == b'\'' {
            in_single = true;
            has_token = true;
            i += 1;
            continue;
        }
        if b == b'"' {
            in_double = true;
            has_token = true;
            i += 1;
            continue;
        }
        if b == b'#' && !has_token {
            // Skip comment until end of line.
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b';' || b == b'\n' || b == b'\r' {
            flush_segment(&mut segments, &mut tokens, &mut current, &mut has_token, SegmentSep::Chain);
            i += 1;
            continue;
        }
        if b == b'&' && i + 1 < bytes.len() && bytes[i + 1] == b'&' {
            flush_segment(&mut segments, &mut tokens, &mut current, &mut has_token, SegmentSep::Chain);
            i += 2;
            continue;
        }
        if b == b'|' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'|' {
                flush_segment(&mut segments, &mut tokens, &mut current, &mut has_token, SegmentSep::Chain);
                i += 2;
            } else {
                flush_segment(&mut segments, &mut tokens, &mut current, &mut has_token, SegmentSep::Pipe);
                i += 1;
            }
            continue;
        }
        if b.is_ascii_whitespace() {
            flush_token(&mut tokens, &mut current, &mut has_token);
            i += 1;
            continue;
        }

        let ch = command[i..].chars().next().unwrap();
        current.push(ch);
        has_token = true;
        i += ch.len_utf8();
    }

    flush_segment(&mut segments, &mut tokens, &mut current, &mut has_token, SegmentSep::None);
    segments
}

fn is_env_assignment(token: &str) -> bool {
    let Some((name, _)) = token.split_once('=') else {
        return false;
    };
    !name.is_empty()
        && name
            .bytes()
            .next()
            .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn executable_basename(token: &str) -> String {
    let unquoted = token.trim_matches(|c| matches!(c, '\'' | '"'));
    let base = unquoted
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(unquoted)
        .to_ascii_lowercase();
    base.strip_suffix(".exe").unwrap_or(&base).to_owned()
}

fn is_python_executable(name: &str) -> bool {
    if matches!(
        name,
        "python" | "python3" | "python2" | "pytest" | "py.test" | "ipython" | "ipython3"
            | "pip" | "pip3" | "ruff" | "mypy" | "flake8" | "black"
    ) {
        return true;
    }
    if let Some(rest) = name.strip_prefix("python3.") {
        return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit() || b == b'.');
    }
    false
}

fn is_cargo_executable(name: &str) -> bool {
    matches!(name, "cargo" | "rustc" | "rustup" | "rustfmt" | "clippy-driver" | "miri")
}

fn is_git_executable(name: &str) -> bool {
    matches!(name, "git" | "gh")
}

fn is_node_executable(name: &str) -> bool {
    matches!(
        name,
        "node" | "npm" | "npx" | "pnpm" | "pnpx" | "yarn" | "bun" | "bunx" | "deno"
            | "tsx" | "ts-node" | "vitest" | "jest" | "mocha" | "eslint" | "prettier"
            | "tsc" | "vite" | "esbuild" | "rollup" | "webpack" | "turbo"
    )
}

fn is_search_executable(name: &str) -> bool {
    matches!(
        name,
        "rg" | "grep" | "egrep" | "fgrep" | "ag" | "ack" | "fd" | "find" | "fzf" | "locate"
    )
}

fn is_read_executable(name: &str) -> bool {
    matches!(name, "cat" | "head" | "tail" | "bat" | "less" | "more" | "nl")
}

fn classify_executable(name: &str) -> Option<ThreadActivityKind> {
    if is_cargo_executable(name) {
        return Some(ThreadActivityKind::Cargo);
    }
    if is_git_executable(name) {
        return Some(ThreadActivityKind::Git);
    }
    if is_node_executable(name) {
        return Some(ThreadActivityKind::Node);
    }
    if is_python_executable(name) {
        return Some(ThreadActivityKind::Python);
    }
    if is_search_executable(name) {
        return Some(ThreadActivityKind::Search);
    }
    if is_read_executable(name) {
        return Some(ThreadActivityKind::Read);
    }
    None
}

fn classify_tool_runner(base: &str, tokens: &[String], idx: usize) -> Option<ThreadActivityKind> {
    if !matches!(base, "uv" | "poetry" | "pipenv" | "conda" | "pdm" | "hatch") {
        return None;
    }
    let mut sub = idx + 1;
    while sub < tokens.len() {
        let arg = tokens[sub].as_str();
        if arg == "run" {
            sub += 1;
            while sub < tokens.len() {
                let next = tokens[sub].as_str();
                if next.starts_with('-') || is_env_assignment(next) {
                    sub += 1;
                    if matches!(
                        next,
                        "-n" | "--name" | "-p" | "--python" | "--with" | "--directory" | "--project"
                    ) && sub < tokens.len()
                    {
                        sub += 1;
                    }
                    continue;
                }
                let inner = executable_basename(next);
                return classify_executable(&inner).or(Some(ThreadActivityKind::Python));
            }
            return Some(ThreadActivityKind::Python);
        }
        if base == "uv" && matches!(arg, "pip" | "sync" | "lock" | "venv" | "pytest") {
            return Some(ThreadActivityKind::Python);
        }
        if arg.starts_with('-') {
            sub += 1;
            continue;
        }
        break;
    }
    None
}

/// Attempts to unwrap `bash -c "..."`, `zsh -lc '...'`, `/bin/sh -euo pipefail -c "..."`,
/// or provider-prefixed `bash <command...>`.
fn unwrap_shell_invocation(tokens: &[String], idx: usize) -> Option<String> {
    let mut pos = idx + 1;
    while pos < tokens.len() {
        let arg = tokens[pos].as_str();
        if arg == "--" {
            pos += 1;
            break;
        }
        if arg == "-o" || arg == "+o" {
            // Skip `-o pipefail` option argument.
            pos += 2;
            continue;
        }
        if arg.starts_with('-') && arg.len() > 1 && !arg.starts_with("--") {
            // Combined short flags such as `-lc`, `-ec`, `-xlc`, or plain `-c`.
            if arg[1..].bytes().all(|b| b.is_ascii_alphabetic()) {
                if arg.ends_with('c') {
                    return tokens.get(pos + 1).cloned();
                }
                pos += 1;
                continue;
            }
        }
        if arg.starts_with("--") {
            pos += 1;
            continue;
        }
        break;
    }

    // Handle provider-style `bash cd /repo && cargo test` when the first positional arg is
    // clearly a command or builtin rather than a `.sh` script file path.
    let first_pos = tokens.get(pos)?;
    if tokens.len() > pos + 1 && !first_pos.ends_with(".sh") && !first_pos.ends_with(".bash") {
        let base = executable_basename(first_pos);
        if is_known_command_name(&base) {
            return Some(tokens[pos..].join(" "));
        }
    }
    None
}

/// Returns:
/// - `Some(Some(kind))` when a primary recognizable toolchain/activity is found (stop immediately)
/// - `Some(None)` when the segment is a generic non-prep command (stop if piped, else return Terminal)
/// - `None` when the segment is pure preparation or a chain banner (keep scanning next segment)
fn classify_segment(seg: &ShellSegment, depth: usize) -> Option<Option<ThreadActivityKind>> {
    let tokens = &seg.tokens;
    let mut idx = 0;

    while idx < tokens.len() {
        let tok = tokens[idx].as_str();
        if is_env_assignment(tok) {
            idx += 1;
            continue;
        }
        let base = executable_basename(tok);

        if SHELL_WRAPPER_COMMANDS.contains(&base.as_str()) {
            idx += 1;
            while idx < tokens.len() {
                let arg = tokens[idx].as_str();
                if base == "command" && matches!(arg, "-v" | "-V" | "--version") {
                    // `command -v cargo` inspects existence rather than executing cargo.
                    return Some(Some(ThreadActivityKind::Terminal));
                }
                if arg.starts_with('-') {
                    idx += 1;
                    if matches!(arg, "-u" | "-n" | "-s" | "-k" | "-C" | "--chdir" | "-g" | "-i")
                        && idx < tokens.len()
                    {
                        idx += 1;
                    }
                    continue;
                }
                if base == "timeout"
                    && arg
                        .bytes()
                        .all(|b| b.is_ascii_digit() || matches!(b, b's' | b'm' | b'h' | b'd' | b'.'))
                {
                    idx += 1;
                    continue;
                }
                if is_env_assignment(arg) {
                    idx += 1;
                    continue;
                }
                break;
            }
            continue;
        }

        if SHELL_PREP_COMMANDS.contains(&base.as_str()) {
            return None;
        }

        if SHELL_BANNER_COMMANDS.contains(&base.as_str()) {
            // Skip banner `echo "..." && cargo test`, but never treat `echo "cargo test"` or
            // `echo "python3" | cat` as the downstream command.
            return if seg.sep == SegmentSep::Chain {
                None
            } else {
                Some(Some(ThreadActivityKind::Terminal))
            };
        }

        if SHELL_BINARIES.contains(&base.as_str()) && depth < MAX_UNWRAP_DEPTH {
            if let Some(inner) = unwrap_shell_invocation(tokens, idx) {
                return classify_command_inner(&inner, depth + 1).map(Some);
            }
            return Some(Some(ThreadActivityKind::Terminal));
        }

        if let Some(kind) = classify_executable(&base) {
            return Some(Some(kind));
        }

        if let Some(kind) = classify_tool_runner(&base, tokens, idx) {
            return Some(Some(kind));
        }

        // Non-prep generic command (e.g. `ls`, `mkdir`, `rm`, `sed`, `awk`, custom script).
        return Some(None);
    }

    None
}

fn classify_command_inner(command: &str, depth: usize) -> Option<ThreadActivityKind> {
    if depth > MAX_UNWRAP_DEPTH {
        return Some(ThreadActivityKind::Terminal);
    }
    let segments = tokenize_shell_segments(command);
    let mut i = 0;
    while i < segments.len() {
        let seg = &segments[i];
        match classify_segment(seg, depth) {
            Some(Some(kind)) => return Some(kind),
            Some(None) => {
                // Stop on a pipe after a generic command (e.g. `ls | grep cargo` stays Terminal).
                if seg.sep == SegmentSep::Pipe {
                    return Some(ThreadActivityKind::Terminal);
                }
                // For `mkdir -p out && cargo build`, keep scanning past simple setup commands.
                let first_base = seg
                    .tokens
                    .iter()
                    .find(|t| !is_env_assignment(t))
                    .map(|t| executable_basename(t));
                if seg.sep == SegmentSep::Chain
                    && matches!(first_base.as_deref(), Some("mkdir" | "touch" | "chmod"))
                {
                    i += 1;
                    continue;
                }
                return Some(ThreadActivityKind::Terminal);
            }
            None => {
                i += 1;
            }
        }
    }
    None
}

fn classify_command_str(command: &str, depth: usize) -> ThreadActivityKind {
    classify_command_inner(command, depth).unwrap_or(ThreadActivityKind::Terminal)
}

fn is_mcp_tool(lower_name: &str, input: &Value) -> bool {
    if lower_name.starts_with("mcp tool ")
        || lower_name.starts_with("mcp__")
        || lower_name.starts_with("mcp_")
        || lower_name.starts_with("mcp:")
        || lower_name == "call_mcp_tool"
        || lower_name.starts_with("cgear_")
        || lower_name.starts_with("lody_")
    {
        return true;
    }
    if let Some(obj) = input.as_object() {
        if obj.get("ServerName").and_then(Value::as_str).is_some()
            && obj.get("ToolName").and_then(Value::as_str).is_some()
        {
            return true;
        }
    }
    false
}

fn is_web_tool(lower_name: &str) -> bool {
    matches!(
        lower_name,
        "search_web"
            | "web_search"
            | "web_fetch"
            | "fetch_url"
            | "read_url_content"
            | "open_url"
            | "preview_browser"
    ) || lower_name.contains("web_search")
        || lower_name.contains("search_web")
        || lower_name.contains("web_fetch")
        || lower_name.contains("fetch_url")
        || lower_name.contains("read_url")
        || lower_name.contains("browser")
        || lower_name.contains("playwright")
        || lower_name.contains("puppeteer")
        || lower_name.contains("open_url")
        || lower_name == "webfetch"
        || lower_name == "websearch"
}

fn is_shell_tool_name(lower_name: &str) -> bool {
    matches!(
        lower_name,
        "bash"
            | "sh"
            | "zsh"
            | "shell"
            | "exec"
            | "terminal"
            | "cmd"
            | "run_command"
            | "command"
            | "run"
            | "commandexecution"
    ) || lower_name.contains("shell")
        || lower_name.contains("exec")
        || lower_name.contains("command")
        || lower_name.contains("terminal")
}

fn is_edit_tool(lower_name: &str, input: &Value) -> bool {
    if matches!(lower_name, "filechange" | "file_change" | "apply_patch") {
        return true;
    }
    if let Some(obj) = input.as_object() {
        if EDIT_INPUT_KEYS.iter().any(|k| obj.contains_key(*k)) {
            return true;
        }
    }
    [
        "edit",
        "write",
        "patch",
        "replace",
        "create_file",
        "delete_file",
        "remove_file",
        "insert",
        "modify",
        "update_file",
        "filechange",
        "file_change",
    ]
    .iter()
    .any(|kw| lower_name.contains(kw))
}

fn is_search_tool(lower_name: &str) -> bool {
    [
        "search",
        "grep",
        "rg",
        "find",
        "glob",
        "list_dir",
        "list_files",
        "browse",
        "query",
        "lookup",
    ]
    .iter()
    .any(|kw| lower_name.contains(kw))
}

fn is_read_tool(lower_name: &str) -> bool {
    lower_name.starts_with("file ")
        || [
            "read",
            "cat",
            "view",
            "open_file",
            "get_file",
            "inspect",
            "stat",
            "fetch",
        ]
        .iter()
        .any(|kw| lower_name.contains(kw))
}

/// Derives a privacy-preserving activity category from a tool call without executing
/// commands or exposing raw command strings, arguments, URLs, or file paths.
pub fn classify_tool_call_activity(tool_name: &str, input: &Value) -> ThreadActivityKind {
    let lower = tool_name.trim().to_ascii_lowercase();

    // Check command field / raw command tool_name first so shell wrappers classify accurately.
    if let Some(raw_cmd) = extract_raw_command(tool_name, input) {
        return classify_command_str(&raw_cmd, 0);
    }

    if is_web_tool(&lower) {
        return ThreadActivityKind::Web;
    }

    if is_mcp_tool(&lower, input) {
        return ThreadActivityKind::Mcp;
    }

    if is_shell_tool_name(&lower) {
        return ThreadActivityKind::Terminal;
    }

    if is_edit_tool(&lower, input) {
        return ThreadActivityKind::Edit;
    }

    if is_search_tool(&lower) {
        return ThreadActivityKind::Search;
    }

    if is_read_tool(&lower) {
        return ThreadActivityKind::Read;
    }

    ThreadActivityKind::Tool
}

pub fn is_active_tool_status(status: ToolCallStatus) -> bool {
    matches!(status, ToolCallStatus::InProgress | ToolCallStatus::Pending)
}

/// Derives the active activity for a running thread directly from `turn_items`.
/// Always returns `None` when `status != ThreadStatus::Running`.
pub fn derive_thread_active_activity(
    conn: &Connection,
    thread_id: &ThreadId,
    status: ThreadStatus,
    active_run_id: Option<&RunId>,
    exclude_item_id: Option<&str>,
) -> Result<Option<ThreadActivityKind>> {
    if status != ThreadStatus::Running {
        return Ok(None);
    }

    let mut stmt = if active_run_id.is_some() {
        conn.prepare_cached(
            "SELECT id, payload_json
             FROM turn_items INDEXED BY idx_turn_items_active_tool
             WHERE thread_id = ?1
               AND item_type = 'tool_call'
               AND run_id = ?2
               AND json_extract(payload_json, '$.status') IN ('inProgress', 'pending')
             ORDER BY
               CASE json_extract(payload_json, '$.status') WHEN 'inProgress' THEN 0 ELSE 1 END ASC,
               ordinal DESC
             LIMIT 4",
        )?
    } else {
        conn.prepare_cached(
            "SELECT id, payload_json
             FROM turn_items INDEXED BY idx_turn_items_active_tool
             WHERE thread_id = ?1
               AND item_type = 'tool_call'
               AND json_extract(payload_json, '$.status') IN ('inProgress', 'pending')
             ORDER BY
               CASE json_extract(payload_json, '$.status') WHEN 'inProgress' THEN 0 ELSE 1 END ASC,
               ordinal DESC
             LIMIT 4",
        )?
    };

    let rows: Vec<(String, String)> = if let Some(run_id) = active_run_id {
        stmt.query_map(params![thread_id.as_str(), run_id.as_str()], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?
        .collect::<rusqlite::Result<_>>()?
    } else {
        stmt.query_map(params![thread_id.as_str()], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?
        .collect::<rusqlite::Result<_>>()?
    };

    for (id, payload_json) in rows {
        if exclude_item_id == Some(id.as_str()) {
            continue;
        }
        if let Ok(TurnItem::ToolCall {
            tool_name, input, ..
        }) = serde_json::from_str::<TurnItem>(&payload_json)
        {
            return Ok(Some(classify_tool_call_activity(&tool_name, &input)));
        }
    }

    // If no tool call is running, check whether the latest item in the active run is streaming reasoning.
    let reasoning_streaming: Option<i64> = if let Some(run_id) = active_run_id {
        let mut stmt = conn.prepare_cached(
            "SELECT CASE WHEN item_type = 'reasoning' AND json_extract(payload_json, '$.streaming') = 1 THEN 1 ELSE 0 END
             FROM turn_items
             WHERE thread_id = ?1 AND run_id = ?2
             ORDER BY ordinal DESC
             LIMIT 1",
        )?;
        stmt.query_row(params![thread_id.as_str(), run_id.as_str()], |row| {
            row.get(0)
        })
        .optional()?
    } else {
        None
    };

    if reasoning_streaming == Some(1) {
        return Ok(Some(ThreadActivityKind::Thinking));
    }

    Ok(None)
}

/// Batch-hydrates `active_activity` for a slice of threads.
///
/// Executes zero SQL queries when no thread is `Running`. For running threads, performs
/// one partial-index query across active tool calls (`idx_turn_items_active_tool`) and
/// only checks streaming reasoning for running threads that have no active tool call.
pub fn derive_threads_active_activities(
    conn: &Connection,
    threads: &mut [cgear_contracts::ThreadShell],
) -> Result<()> {
    let mut running_by_thread: std::collections::HashMap<String, Vec<usize>> =
        std::collections::HashMap::new();
    for (idx, thread) in threads.iter_mut().enumerate() {
        thread.active_activity = None;
        if thread.status == ThreadStatus::Running {
            running_by_thread
                .entry(thread.id.as_str().to_owned())
                .or_default()
                .push(idx);
        }
    }
    if running_by_thread.is_empty() {
        return Ok(());
    }

    let mut stmt = conn.prepare_cached(
        "SELECT thread_id, run_id, payload_json
         FROM turn_items INDEXED BY idx_turn_items_active_tool
         WHERE item_type = 'tool_call'
           AND json_extract(payload_json, '$.status') IN ('inProgress', 'pending')
         ORDER BY
           thread_id ASC,
           CASE json_extract(payload_json, '$.status') WHEN 'inProgress' THEN 0 ELSE 1 END ASC,
           ordinal DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, Option<String>>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    for row in rows {
        let (thread_id, run_id, payload_json) = row?;
        let Some(indices) = running_by_thread.get(&thread_id) else {
            continue;
        };
        let needs_match = indices.iter().any(|&idx| {
            let thread = &threads[idx];
            thread.active_activity.is_none()
                && match thread.active_run_id.as_ref() {
                    Some(active_run_id) => run_id.as_deref() == Some(active_run_id.as_str()),
                    None => true,
                }
        });
        if !needs_match {
            continue;
        }
        let Ok(TurnItem::ToolCall {
            tool_name, input, ..
        }) = serde_json::from_str::<TurnItem>(&payload_json)
        else {
            continue;
        };
        let activity = classify_tool_call_activity(&tool_name, &input);
        for &idx in indices {
            let thread = &mut threads[idx];
            if thread.active_activity.is_none()
                && match thread.active_run_id.as_ref() {
                    Some(active_run_id) => run_id.as_deref() == Some(active_run_id.as_str()),
                    None => true,
                }
            {
                thread.active_activity = Some(activity);
            }
        }
    }

    let mut reasoning_stmt = conn.prepare_cached(
        "SELECT CASE WHEN item_type = 'reasoning' AND json_extract(payload_json, '$.streaming') = 1 THEN 1 ELSE 0 END
         FROM turn_items
         WHERE thread_id = ?1 AND run_id = ?2
         ORDER BY ordinal DESC
         LIMIT 1",
    )?;
    for indices in running_by_thread.into_values() {
        for idx in indices {
            let thread = &mut threads[idx];
            if thread.active_activity.is_some() {
                continue;
            }
            let Some(run_id) = thread.active_run_id.as_ref() else {
                continue;
            };
            let reasoning_streaming: Option<i64> = reasoning_stmt
                .query_row(params![thread.id.as_str(), run_id.as_str()], |row| {
                    row.get(0)
                })
                .optional()?;
            if reasoning_streaming == Some(1) {
                thread.active_activity = Some(ThreadActivityKind::Thinking);
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn classifies_toolchains_from_fields_wrappers_and_compound_commands() {
        // Cargo / Rust
        assert_eq!(
            classify_tool_call_activity(
                "run_command",
                &json!({"CommandLine": "RUSTUP_HOME=$HOME/.rustup CARGO_HOME=$HOME/.cargo cargo test --offline -p cgear-core -- --test-threads=1"})
            ),
            ThreadActivityKind::Cargo
        );
        // cargo test | tail MUST remain Cargo (first recognizable primary toolchain wins).
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "cargo test --offline 2>&1 | tail -n 50"})),
            ThreadActivityKind::Cargo
        );
        // Codex /bin/bash -lc wrapped command.
        assert_eq!(
            classify_tool_call_activity(
                "commandExecution",
                &json!({"command": "/bin/bash -lc 'cd /repo && export CI=1 && /home/u/.cargo/bin/cargo clippy --all-targets'"})
            ),
            ThreadActivityKind::Cargo
        );
        // Nested wrapper (timeout + zsh -lc).
        assert_eq!(
            classify_tool_call_activity(
                "bash",
                &json!({"command": "timeout 60 zsh -lc \"cd /repo && rustc --version\""})
            ),
            ThreadActivityKind::Cargo
        );
        // Banner echo before && skips to primary toolchain.
        assert_eq!(
            classify_tool_call_activity(
                "bash",
                &json!({"command": "echo '=== Running tests ===' && cargo test --offline"})
            ),
            ThreadActivityKind::Cargo
        );

        // Git
        assert_eq!(
            classify_tool_call_activity("git status -sb", &json!({})),
            ThreadActivityKind::Git
        );
        assert_eq!(
            classify_tool_call_activity(
                "commandExecution",
                &json!({"command": "/bin/zsh -lc 'cd /repo && git diff --stat | head -n 20'"})
            ),
            ThreadActivityKind::Git
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "gh pr view 132 --json title"})),
            ThreadActivityKind::Git
        );
        // git grep stays Git (first primary executable).
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "git grep python3"})),
            ThreadActivityKind::Git
        );

        // Node / JS
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "cd /web && pnpm exec vitest run"})),
            ThreadActivityKind::Node
        );
        assert_eq!(
            classify_tool_call_activity("sh -c \"/usr/local/bin/node scripts/check-repo.mjs\"", &json!({})),
            ThreadActivityKind::Node
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "bun test && bun run build"})),
            ThreadActivityKind::Node
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "npx tsc --noEmit | head -n 30"})),
            ThreadActivityKind::Node
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "npm run lint"})),
            ThreadActivityKind::Node
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "yarn build"})),
            ThreadActivityKind::Node
        );

        // Python
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "python3 script.py --secret=xyz"})),
            ThreadActivityKind::Python
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "cd /repo && python -m pytest tests/"})),
            ThreadActivityKind::Python
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "FOO=1 .venv/bin/python3.12 app.py"})),
            ThreadActivityKind::Python
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "uv run --with numpy pytest"})),
            ThreadActivityKind::Python
        );
        assert_eq!(
            classify_tool_call_activity("python3 -c \"import os; os.system('cargo test')\"", &json!({})),
            ThreadActivityKind::Python
        );

        // Search & Read commands reuse existing Search / Read categories.
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "cd /repo && rg -n Sidebar src/ | head -n 20"})),
            ThreadActivityKind::Search
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "find crates -name '*.rs'"})),
            ThreadActivityKind::Search
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "cat Cargo.toml"})),
            ThreadActivityKind::Read
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "head -n 40 src/contracts.ts"})),
            ThreadActivityKind::Read
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "tail -n 20 server.log"})),
            ThreadActivityKind::Read
        );

        // Provider-prefixed long tool names containing commands (e.g. Antigravity ACP).
        assert_eq!(
            classify_tool_call_activity("bash cd /repo && cargo check --workspace", &json!({})),
            ThreadActivityKind::Cargo
        );
        assert_eq!(
            classify_tool_call_activity("/bin/bash -lc 'git log -n 5 --oneline'", &json!({})),
            ThreadActivityKind::Git
        );
    }

    #[test]
    fn prevents_keyword_false_positives_and_keeps_unknown_shell_as_terminal() {
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "echo \"cargo test\""})),
            ThreadActivityKind::Terminal
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "echo python3"})),
            ThreadActivityKind::Terminal
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "echo \"python3\" | cat"})),
            ThreadActivityKind::Terminal
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "grep -n python3 README.md"})),
            ThreadActivityKind::Search
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "grep \"cargo test\" README.md"})),
            ThreadActivityKind::Search
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "ls -la | grep cargo"})),
            ThreadActivityKind::Terminal
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "command -v cargo"})),
            ThreadActivityKind::Terminal
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "command -v python3"})),
            ThreadActivityKind::Terminal
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "bash run_cargo.sh"})),
            ThreadActivityKind::Terminal
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "ls -la /tmp/cargo"})),
            ThreadActivityKind::Terminal
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "mkdir -p /tmp/node_modules"})),
            ThreadActivityKind::Terminal
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "mkdir -p out && cargo build"})),
            ThreadActivityKind::Cargo
        );
        // UTF-8 safe tokenization with Chinese text inside quotes.
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "echo \"运行测试\" && cargo test"})),
            ThreadActivityKind::Cargo
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "echo \"运行 cargo test\""})),
            ThreadActivityKind::Terminal
        );
    }

    #[test]
    fn classifies_file_change_search_web_mcp_and_fallback_tools() {
        assert_eq!(
            classify_tool_call_activity("fileChange", &json!({"changes": []})),
            ThreadActivityKind::Edit
        );
        assert_eq!(
            classify_tool_call_activity("read_file", &json!({"Path": "/repo/src/main.rs"})),
            ThreadActivityKind::Read
        );
        assert_eq!(
            classify_tool_call_activity("File src/ui/Sidebar.tsx", &json!({"Path": "src/ui/Sidebar.tsx"})),
            ThreadActivityKind::Read
        );
        assert_eq!(
            classify_tool_call_activity("File src/ui/Sidebar.tsx", &json!({"Edits": []})),
            ThreadActivityKind::Edit
        );
        assert_eq!(
            classify_tool_call_activity("edit_file", &json!({"Target": "a", "Replacement": "b"})),
            ThreadActivityKind::Edit
        );
        assert_eq!(
            classify_tool_call_activity("grep_search", &json!({"query": "foo"})),
            ThreadActivityKind::Search
        );
        assert_eq!(
            classify_tool_call_activity("search_web", &json!({"query": "rust"})),
            ThreadActivityKind::Web
        );
        assert_eq!(
            classify_tool_call_activity("MCP Tool watch_pr", &json!({"ServerName": "gh", "ToolName": "watch_pr"})),
            ThreadActivityKind::Mcp
        );
        assert_eq!(
            classify_tool_call_activity("cgear_thread_read", &json!({"threadId": "t1"})),
            ThreadActivityKind::Mcp
        );
        assert_eq!(
            classify_tool_call_activity("custom_mystery_op", &json!({"foo": "bar"})),
            ThreadActivityKind::Tool
        );
    }

    #[test]
    fn derive_threads_active_activities_matches_single_thread_derivation() {
        use cgear_contracts::{
            Actor, CreationSource, InteractionMode, IsoDateTime, ModelSelection, ProjectId,
            ProviderInstanceId, RunId, RunRecord, RunStatus, RuntimeMode, ThreadId, ThreadLineage,
            ThreadShell, TurnItemId,
        };

        let mut db = crate::persistence::Database::open_in_memory().expect("open db");
        let ts = IsoDateTime::new("2026-12-31T00:00:00.000Z");
        let model = ModelSelection {
            instance_id: ProviderInstanceId::new("pi"),
            model: "default".to_owned(),
            options: Vec::new(),
        };
        let make_thread = |id: &str, status: ThreadStatus, active_run: Option<&str>| ThreadShell {
            id: ThreadId::new(id),
            project_id: None::<ProjectId>,
            title: id.to_owned(),
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: model.clone(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            lineage: ThreadLineage {
                parent_thread_id: None,
                relationship_to_parent: None,
                root_thread_id: ThreadId::new(id),
                side_chat_context_thread_id: None,
            },
            forked_from_thread_id: None,
            forked_from_run_id: None,
            status,
            active_run_id: active_run.map(RunId::new),
            latest_run_id: active_run.map(RunId::new),
            active_provider_thread_id: None,
            pending_request_count: 0,
            item_count: 0,
            last_error: None,
            latest_message_preview: None,
            created_at: ts.clone(),
            updated_at: ts.clone(),
            archived_at: None,
            workspace: None,
            link_origin: None,
            handoff: None,
            pinned_at: None,
            goal: None,
            queue_held: false,
            limit_recovery: None,
            settled_override: None,
            settled_at: None,
            unsettled_at: None,
            snoozed_until: None,
            last_visited_at: None,
            last_activity_at: None,
            unread_override: false,
            tags: Vec::new(),
            group: None,
            side_chat: false,
            session_epoch: 1,
            attached_topic_id: None,
            context_policy: cgear_contracts::ThreadContextPolicy::Normal,
            issues: Vec::new(),
            pull_requests: Vec::new(),
            active_activity: None,
        };
        let make_run = |id: &str, tid: &str, status: RunStatus| RunRecord {
            id: RunId::new(id),
            thread_id: ThreadId::new(tid),
            ordinal: 1,
            status,
            provider_instance_id: ProviderInstanceId::new("pi"),
            model_selection: model.clone(),
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            created_by: Actor::User,
            creation_source: CreationSource::Client,
            parent_run_id: None,
            delegated_task_id: None,
            requested_at: ts.clone(),
            started_at: Some(ts.clone()),
            completed_at: None,
            error: None,
            attachments: Vec::new(),
            usage: None,
            queue_order: None,
            follows_thread_selection: false,
            output_schema: None,
            structured_output: None,
            fresh_context: false,
            delegation_grant: None,
        };

        let mut threads = vec![
            make_thread("t-idle", ThreadStatus::Idle, None),
            make_thread("t-tools", ThreadStatus::Running, Some("r-tools")),
            make_thread("t-reasoning", ThreadStatus::Running, Some("r-reasoning")),
            make_thread("t-quiet", ThreadStatus::Running, Some("r-quiet")),
        ];

        db.transaction(|tx| {
            for t in &threads {
                crate::ProjectionStore::upsert_thread(tx, t)?;
            }
            crate::ProjectionStore::upsert_run(tx, &make_run("r-tools", "t-tools", RunStatus::Running))?;
            crate::ProjectionStore::upsert_run(
                tx,
                &make_run("r-reasoning", "t-reasoning", RunStatus::Running),
            )?;
            crate::ProjectionStore::upsert_run(tx, &make_run("r-quiet", "t-quiet", RunStatus::Running))?;
            crate::ProjectionStore::upsert_run(
                tx,
                &RunRecord {
                    ordinal: 2,
                    ..make_run("r-old", "t-reasoning", RunStatus::Completed)
                },
            )?;

            // Idle thread has a stale inProgress tool call — must remain None.
            crate::ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::ToolCall {
                    id: TurnItemId::new("tc-idle"),
                    thread_id: ThreadId::new("t-idle"),
                    run_id: None,
                    native_item_id: None,
                    tool_name: "bash".to_owned(),
                    input: json!({"command": "cargo test"}),
                    output: None,
                    status: ToolCallStatus::InProgress,
                    exit_code: None,
                    details_truncated: false,
                    started_at: Some(ts.clone()),
                    completed_at: None,
                    updated_at: ts.clone(),
                },
            )?;
            // Running thread has newer pending read and older inProgress cargo tool — inProgress wins.
            crate::ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::ToolCall {
                    id: TurnItemId::new("tc-inprog"),
                    thread_id: ThreadId::new("t-tools"),
                    run_id: Some(RunId::new("r-tools")),
                    native_item_id: None,
                    tool_name: "bash".to_owned(),
                    input: json!({"command": "cargo check"}),
                    output: None,
                    status: ToolCallStatus::InProgress,
                    exit_code: None,
                    details_truncated: false,
                    started_at: Some(ts.clone()),
                    completed_at: None,
                    updated_at: ts.clone(),
                },
            )?;
            crate::ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::ToolCall {
                    id: TurnItemId::new("tc-pending"),
                    thread_id: ThreadId::new("t-tools"),
                    run_id: Some(RunId::new("r-tools")),
                    native_item_id: None,
                    tool_name: "read_file".to_owned(),
                    input: json!({"Path": "/tmp/a.rs"}),
                    output: None,
                    status: ToolCallStatus::Pending,
                    exit_code: None,
                    details_truncated: false,
                    started_at: Some(ts.clone()),
                    completed_at: None,
                    updated_at: ts.clone(),
                },
            )?;
            // Reasoning thread has an active tool call on a *different* run, plus streaming reasoning on active run.
            crate::ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::ToolCall {
                    id: TurnItemId::new("tc-wrong-run"),
                    thread_id: ThreadId::new("t-reasoning"),
                    run_id: Some(RunId::new("r-old")),
                    native_item_id: None,
                    tool_name: "bash".to_owned(),
                    input: json!({"command": "git status"}),
                    output: None,
                    status: ToolCallStatus::InProgress,
                    exit_code: None,
                    details_truncated: false,
                    started_at: Some(ts.clone()),
                    completed_at: None,
                    updated_at: ts.clone(),
                },
            )?;
            crate::ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::Reasoning {
                    id: TurnItemId::new("rs-active"),
                    thread_id: ThreadId::new("t-reasoning"),
                    run_id: Some(RunId::new("r-reasoning")),
                    text: "thinking".to_owned(),
                    streaming: true,
                    created_at: ts.clone(),
                    updated_at: ts.clone(),
                },
            )?;
            // Quiet running thread has non-streaming reasoning only.
            crate::ProjectionStore::upsert_turn_item(
                tx,
                &TurnItem::Reasoning {
                    id: TurnItemId::new("rs-done"),
                    thread_id: ThreadId::new("t-quiet"),
                    run_id: Some(RunId::new("r-quiet")),
                    text: "done".to_owned(),
                    streaming: false,
                    created_at: ts.clone(),
                    updated_at: ts.clone(),
                },
            )?;
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed db");

        derive_threads_active_activities(db.connection(), &mut threads).expect("batch hydrate");
        for thread in &threads {
            let expected = derive_thread_active_activity(
                db.connection(),
                &thread.id,
                thread.status,
                thread.active_run_id.as_ref(),
                None,
            )
            .expect("single hydrate");
            assert_eq!(thread.active_activity, expected, "mismatch for {}", thread.id);
        }
        assert_eq!(threads[0].active_activity, None);
        assert_eq!(threads[1].active_activity, Some(ThreadActivityKind::Cargo));
        assert_eq!(threads[2].active_activity, Some(ThreadActivityKind::Thinking));
        assert_eq!(threads[3].active_activity, None);
    }
}
