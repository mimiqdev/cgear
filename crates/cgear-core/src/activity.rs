use anyhow::Result;
use cgear_contracts::{RunId, ThreadActivityKind, ThreadId, ThreadStatus, ToolCallStatus, TurnItem};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;

const COMMAND_INPUT_KEYS: &[&str] = &["command", "CommandLine", "cmd", "script"];
const EDIT_INPUT_KEYS: &[&str] = &["Edits", "Replacement", "Content", "edits"];

const SHELL_PREFIX_COMMANDS: &[&str] = &[
    "cd", "export", "source", ".", "unset", "alias", "umask", "ulimit", "pushd", "popd", "set",
    "true", "false", ":",
];

const SHELL_WRAPPER_COMMANDS: &[&str] = &[
    "env", "sudo", "doas", "timeout", "time", "nice", "nohup", "command", "exec", "setsid",
    "stdbuf", "ionice",
];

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
    let first = lower.split_whitespace().next().unwrap_or("");
    matches!(
        first,
        "cd" | "rg"
            | "git"
            | "npm"
            | "npx"
            | "pnpm"
            | "yarn"
            | "node"
            | "python"
            | "python3"
            | "pytest"
            | "uv"
            | "pip"
            | "pip3"
            | "cargo"
            | "rustc"
            | "nsh"
            | "ls"
            | "cat"
            | "head"
            | "tail"
            | "sed"
            | "awk"
            | "grep"
            | "find"
            | "curl"
            | "sqlite3"
            | "gh"
            | "sh"
            | "bash"
            | "zsh"
            | "mkdir"
            | "rm"
            | "cp"
            | "mv"
            | "chmod"
            | "echo"
            | "printf"
            | "env"
    )
}

fn split_shell_segments(command: &str) -> Vec<&str> {
    let mut segments = Vec::new();
    let mut start = 0;
    let bytes = command.as_bytes();
    let mut i = 0;
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;

    while i < bytes.len() {
        let b = bytes[i];
        if escaped {
            escaped = false;
            i += 1;
            continue;
        }
        if b == b'\\' && !in_single {
            escaped = true;
            i += 1;
            continue;
        }
        if b == b'\'' && !in_double {
            in_single = !in_single;
            i += 1;
            continue;
        }
        if b == b'"' && !in_single {
            in_double = !in_double;
            i += 1;
            continue;
        }
        if !in_single && !in_double {
            let sep_len = if b == b';' || b == b'\n' || b == b'\r' {
                Some(1)
            } else if b == b'&' && i + 1 < bytes.len() && bytes[i + 1] == b'&' {
                Some(2)
            } else if b == b'|' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'|' {
                    Some(2)
                } else {
                    Some(1)
                }
            } else {
                None
            };
            if let Some(len) = sep_len {
                let seg = command[start..i].trim();
                if !seg.is_empty() {
                    segments.push(seg);
                }
                i += len;
                start = i;
                continue;
            }
        }
        i += 1;
    }
    let tail = command[start..].trim();
    if !tail.is_empty() {
        segments.push(tail);
    }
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
    if matches!(name, "python" | "python3" | "python2" | "pytest" | "py.test" | "ipython" | "ipython3") {
        return true;
    }
    if let Some(rest) = name.strip_prefix("python3.") {
        return !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit() || b == b'.');
    }
    false
}

fn is_python_runner_segment(segment: &str) -> bool {
    let tokens: Vec<&str> = segment.split_whitespace().collect();
    let mut idx = 0;

    // Skip leading comments.
    if tokens.first().is_some_and(|t| t.starts_with('#')) {
        return false;
    }

    while idx < tokens.len() {
        let tok = tokens[idx];
        if is_env_assignment(tok) {
            idx += 1;
            continue;
        }
        let base = executable_basename(tok);
        if SHELL_WRAPPER_COMMANDS.contains(&base.as_str()) {
            idx += 1;
            // Skip flags belonging to wrapper (e.g. `timeout 30`, `env -i FOO=bar`, `nice -n 5`).
            while idx < tokens.len() {
                let arg = tokens[idx];
                if arg.starts_with('-') {
                    idx += 1;
                    if matches!(arg, "-u" | "-n" | "-s" | "-k" | "-C" | "--chdir") && idx < tokens.len() {
                        idx += 1;
                    }
                    continue;
                }
                if base == "timeout" && arg.bytes().all(|b| b.is_ascii_digit() || matches!(b, b's' | b'm' | b'h' | b'd' | b'.')) {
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

        if SHELL_PREFIX_COMMANDS.contains(&base.as_str()) {
            return false;
        }

        if is_python_executable(&base) {
            return true;
        }

        // Support `uv run python ...`, `poetry run pytest ...`, `conda run ... python ...`, etc.
        if matches!(base.as_str(), "uv" | "poetry" | "pipenv" | "conda" | "pdm" | "hatch") {
            let mut sub = idx + 1;
            while sub < tokens.len() {
                let arg = tokens[sub];
                if arg == "run" {
                    sub += 1;
                    while sub < tokens.len() {
                        let next = tokens[sub];
                        if next.starts_with('-') || is_env_assignment(next) {
                            sub += 1;
                            if matches!(next, "-n" | "--name" | "-p" | "--python" | "--with" | "--directory" | "--project")
                                && sub < tokens.len()
                            {
                                sub += 1;
                            }
                            continue;
                        }
                        return is_python_executable(&executable_basename(next));
                    }
                    return false;
                }
                if arg.starts_with('-') {
                    sub += 1;
                    continue;
                }
                break;
            }
        }

        return false;
    }

    false
}

fn command_runs_python(command: &str) -> bool {
    let segments = split_shell_segments(command);
    for seg in segments {
        if is_python_runner_segment(seg) {
            return true;
        }
    }
    false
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
        "bash" | "sh" | "zsh" | "shell" | "exec" | "terminal" | "cmd" | "run_command" | "command" | "run"
    ) || lower_name.contains("shell")
        || lower_name.contains("exec")
        || lower_name.contains("command")
        || lower_name.contains("terminal")
}

fn is_edit_tool(lower_name: &str, input: &Value) -> bool {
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

/// Derives a privacy-preserving activity category from a tool call without exposing
/// raw command strings, arguments, URLs, or file paths.
pub fn classify_tool_call_activity(tool_name: &str, input: &Value) -> ThreadActivityKind {
    let lower = tool_name.trim().to_ascii_lowercase();

    // Check shell command first so `bash` running `python3` maps to `Python`.
    if let Some(raw_cmd) = extract_raw_command(tool_name, input) {
        return if command_runs_python(&raw_cmd) {
            ThreadActivityKind::Python
        } else {
            ThreadActivityKind::Terminal
        };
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
             FROM turn_items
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
             FROM turn_items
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
        conn.query_row(
            "SELECT CASE WHEN item_type = 'reasoning' AND json_extract(payload_json, '$.streaming') = 1 THEN 1 ELSE 0 END
             FROM turn_items
             WHERE thread_id = ?1 AND run_id = ?2
             ORDER BY ordinal DESC
             LIMIT 1",
            params![thread_id.as_str(), run_id.as_str()],
            |row| row.get(0),
        )
        .optional()?
    } else {
        None
    };

    if reasoning_streaming == Some(1) {
        return Ok(Some(ThreadActivityKind::Thinking));
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn classifies_shell_and_python_commands_without_false_positives() {
        assert_eq!(
            classify_tool_call_activity("run_command", &json!({"CommandLine": "cargo test --offline"})),
            ThreadActivityKind::Terminal
        );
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
        // Raw command stored in tool_name (Antigravity ACP format).
        assert_eq!(
            classify_tool_call_activity("python3 -c \"print(1)\"", &json!({})),
            ThreadActivityKind::Python
        );
        assert_eq!(
            classify_tool_call_activity("git status -sb", &json!({})),
            ThreadActivityKind::Terminal
        );
        // Argument mentioning python3 must NOT misclassify as Python.
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "echo python3"})),
            ThreadActivityKind::Terminal
        );
        assert_eq!(
            classify_tool_call_activity("bash", &json!({"command": "grep -n python3 README.md"})),
            ThreadActivityKind::Terminal
        );
    }

    #[test]
    fn classifies_file_search_web_mcp_and_fallback_tools() {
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
}
