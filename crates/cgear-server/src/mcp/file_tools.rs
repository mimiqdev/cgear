//! Bounded read-only file inspection MCP tools (`cgear_file_read`, `cgear_file_search`).
//!
//! Scoped strictly to a bound project or an authorized Worker's worktree via
//! `resolve_readonly_repo_target`. Enforces workspace path-jailing, symlink safety,
//! `ServerInternalPaths` protection, and byte/line/match caps. Never allows writes
//! or shell execution.

use super::*;
use cgear_contracts::FileEntryFilter;
use cgear_workspace::filesystem::{read_file_with_options, resolve_safe_path, search_file_entries, search_files_content};
use std::path::Path;

const DEFAULT_FILE_READ_MAX_LINES: usize = 200;
const MAX_FILE_READ_MAX_LINES: usize = 1_000;
const DEFAULT_FILE_READ_MAX_BYTES: usize = 16_000;
const MIN_FILE_BYTES: usize = 256;
const MAX_FILE_BYTES: usize = 65_536;

const DEFAULT_FILE_SEARCH_MAX_RESULTS: usize = 50;
const MAX_FILE_SEARCH_MAX_RESULTS: usize = 200;
const MAX_FILE_SEARCH_QUERY_CHARS: usize = 500;

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "cgear_file_read",
            "description": "Read a bounded UTF-8 text slice from a file inside a bound project or authorized Worker worktree.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "minLength": 1, "description": "Workspace-relative file path." },
                    "startLine": { "type": "integer", "minimum": 1, "description": "1-based start line (default 1)." },
                    "maxLines": { "type": "integer", "minimum": 1, "maximum": MAX_FILE_READ_MAX_LINES, "description": "Max lines (default 200)." },
                    "maxBytes": { "type": "integer", "minimum": MIN_FILE_BYTES, "maximum": MAX_FILE_BYTES, "description": "Max UTF-8 bytes (default 16000)." },
                    "projectId": { "type": "string" },
                    "threadId": { "type": "string" }
                },
                "required": ["path"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Read-only file read",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
        json!({
            "name": "cgear_file_search",
            "description": "Read-only search of file contents (`mode: \"content\"`) or paths (`mode: \"paths\"`) inside a bound project or Worker worktree.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "maxLength": MAX_FILE_SEARCH_QUERY_CHARS },
                    "mode": { "type": "string", "enum": ["content", "paths"] },
                    "caseSensitive": { "type": "boolean" },
                    "wholeWord": { "type": "boolean" },
                    "regex": { "type": "boolean" },
                    "maxResults": { "type": "integer", "minimum": 1, "maximum": MAX_FILE_SEARCH_MAX_RESULTS },
                    "maxBytes": { "type": "integer", "minimum": MIN_FILE_BYTES, "maximum": MAX_FILE_BYTES },
                    "projectId": { "type": "string" },
                    "threadId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Read-only file search",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true,
                "openWorldHint": false
            }
        }),
    ]
}

fn parse_bounded_usize(
    args: &Value,
    names: &[&str],
    default: usize,
    min: usize,
    max: usize,
) -> Result<usize, McpToolError> {
    match optional_u64(args, names)? {
        Some(n) => {
            let n = usize::try_from(n).unwrap_or(usize::MAX);
            if !(min..=max).contains(&n) {
                return Err(McpToolError::invalid(format!(
                    "Argument `{}` must be between {min} and {max}.",
                    names[0]
                )));
            }
            Ok(n)
        }
        None => Ok(default),
    }
}

fn utf8_prefix_within(text: &str, max_bytes: usize) -> (&str, bool) {
    if text.len() <= max_bytes {
        return (text, false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (&text[..end], true)
}

fn push_bounded_json(
    out: &mut Vec<Value>,
    used_bytes: &mut usize,
    max_bytes: usize,
    item: Value,
) -> bool {
    let item_bytes = serde_json::to_vec(&item).map(|b| b.len()).unwrap_or(usize::MAX);
    // Account for array commas/brackets conservatively.
    let extra = if out.is_empty() { 2 } else { 1 };
    let next = used_bytes.saturating_add(item_bytes).saturating_add(extra);
    if next > max_bytes {
        return false;
    }
    *used_bytes = next;
    out.push(item);
    true
}

fn reject_absolute_or_escape_path(raw: &str) -> Result<(), McpToolError> {
    if raw.trim().is_empty() {
        return Err(McpToolError::invalid("Argument `path` must not be empty."));
    }
    if raw.contains('\0') {
        return Err(McpToolError::invalid("Argument `path` must not contain NUL bytes."));
    }
    let p = Path::new(raw);
    if p.is_absolute() || raw.starts_with('/') || raw.starts_with('\\') {
        return Err(McpToolError::forbidden(
            "Argument `path` must be relative to the bound workspace root.",
        ));
    }
    Ok(())
}

impl OrchestratorMcpService {
    fn effective_internal_paths(&self) -> crate::workspace_api::ServerInternalPaths {
        self.internal_paths
            .clone()
            .unwrap_or_else(|| crate::workspace_api::ServerInternalPaths::from_orchestrator(&self.orchestrator))
    }

    pub(super) async fn cgear_file_read(&self, args: &Value) -> Result<Value, McpToolError> {
        let target = self.resolve_readonly_repo_target(args)?;
        let rel_path = required_str(args, &["path"])?;
        reject_absolute_or_escape_path(&rel_path)?;
        let start_line = parse_bounded_usize(args, &["startLine", "start_line"], 1, 1, usize::MAX)?;
        let max_lines = parse_bounded_usize(
            args,
            &["maxLines", "max_lines"],
            DEFAULT_FILE_READ_MAX_LINES,
            1,
            MAX_FILE_READ_MAX_LINES,
        )?;
        let max_bytes = parse_bounded_usize(
            args,
            &["maxBytes", "max_bytes"],
            DEFAULT_FILE_READ_MAX_BYTES,
            MIN_FILE_BYTES,
            MAX_FILE_BYTES,
        )?;

        let root = target.root.clone();
        let internal_paths = self.effective_internal_paths();
        let project_id = target.project_id.clone();
        let thread_id = target.thread_id.clone();

        tokio::task::spawn_blocking(move || -> Result<Value, McpToolError> {
            let canonical_root = std::fs::canonicalize(&root)
                .map_err(|e| McpToolError::not_found(format!("Workspace root unavailable: {e}")))?;
            if internal_paths.is_internal(&canonical_root) {
                return Err(McpToolError::forbidden(
                    "Refusing to read from a server-internal path.",
                ));
            }
            let resolved = resolve_safe_path(&canonical_root, &rel_path).map_err(|e| {
                let msg = e.to_string();
                if msg.contains("escapes") || msg.contains("symlink") || msg.contains("absolute") {
                    McpToolError::forbidden(msg)
                } else {
                    McpToolError::invalid(msg)
                }
            })?;
            if internal_paths.is_internal(&resolved) {
                return Err(McpToolError::forbidden(
                    "Refusing to read a server-internal file.",
                ));
            }
            let meta = std::fs::metadata(&resolved).map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    McpToolError::not_found(format!("File `{rel_path}` not found."))
                } else {
                    McpToolError::new("fs_error", format!("Failed to stat `{rel_path}`: {e}"))
                }
            })?;
            if !meta.is_file() {
                return Err(McpToolError::invalid(format!(
                    "`{rel_path}` is not a regular file."
                )));
            }

            let file = read_file_with_options(&canonical_root, &rel_path, false)
                .map_err(|e| McpToolError::new("fs_error", e.to_string()))?;

            if file.binary {
                return Ok(json!({
                    "projectId": project_id,
                    "threadId": thread_id,
                    "path": file.path,
                    "binary": true,
                    "sizeBytes": file.size_bytes,
                    "sha256": file.sha256,
                    "startLine": start_line,
                    "endLine": start_line.saturating_sub(1),
                    "totalLines": 0,
                    "truncated": file.truncated,
                    "content": ""
                }));
            }

            let lines: Vec<&str> = file.content.lines().collect();
            let total_lines = lines.len();
            let start_idx = start_line.saturating_sub(1).min(total_lines);
            let end_idx = start_idx.saturating_add(max_lines).min(total_lines);
            let slice = lines[start_idx..end_idx].join("\n");
            let (bounded, byte_truncated) = utf8_prefix_within(&slice, max_bytes);
            let truncated = file.truncated || end_idx < total_lines || byte_truncated;
            let returned_end_line = if start_idx >= end_idx {
                start_idx
            } else if byte_truncated {
                start_idx.saturating_add(bounded.lines().count().max(1))
            } else {
                end_idx
            };

            Ok(json!({
                "projectId": project_id,
                "threadId": thread_id,
                "path": file.path,
                "binary": false,
                "sizeBytes": file.size_bytes,
                "sha256": file.sha256,
                "startLine": start_line,
                "endLine": returned_end_line,
                "totalLines": total_lines,
                "truncated": truncated,
                "content": bounded
            }))
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
    }

    pub(super) async fn cgear_file_search(&self, args: &Value) -> Result<Value, McpToolError> {
        let target = self.resolve_readonly_repo_target(args)?;
        let mode = optional_str(args, &["mode"])?
            .map(|m| m.trim().to_ascii_lowercase())
            .unwrap_or_else(|| "content".to_owned());
        if !matches!(mode.as_str(), "content" | "paths") {
            return Err(McpToolError::invalid(format!(
                "Invalid search mode `{mode}`; expected `content` or `paths`."
            )));
        }
        let query = optional_str(args, &["query"])?.unwrap_or_default();
        if query.chars().count() > MAX_FILE_SEARCH_QUERY_CHARS {
            return Err(McpToolError::invalid(format!(
                "Argument `query` must be at most {MAX_FILE_SEARCH_QUERY_CHARS} characters."
            )));
        }
        if mode == "content" && query.is_empty() {
            return Err(McpToolError::invalid(
                "Argument `query` is required when `mode` is `content`.",
            ));
        }
        let case_sensitive = optional_bool(args, &["caseSensitive", "case_sensitive"])?.unwrap_or(false);
        let whole_word = optional_bool(args, &["wholeWord", "whole_word"])?.unwrap_or(false);
        let use_regex = optional_bool(args, &["regex"])?.unwrap_or(false);
        let max_results = parse_bounded_usize(
            args,
            &["maxResults", "max_results"],
            DEFAULT_FILE_SEARCH_MAX_RESULTS,
            1,
            MAX_FILE_SEARCH_MAX_RESULTS,
        )?;
        let max_bytes = parse_bounded_usize(
            args,
            &["maxBytes", "max_bytes"],
            DEFAULT_FILE_READ_MAX_BYTES,
            MIN_FILE_BYTES,
            MAX_FILE_BYTES,
        )?;

        let root = target.root.clone();
        let internal_paths = self.effective_internal_paths();
        let project_id = target.project_id.clone();
        let thread_id = target.thread_id.clone();

        tokio::task::spawn_blocking(move || -> Result<Value, McpToolError> {
            let canonical_root = std::fs::canonicalize(&root)
                .map_err(|e| McpToolError::not_found(format!("Workspace root unavailable: {e}")))?;
            if internal_paths.is_internal(&canonical_root) {
                return Err(McpToolError::forbidden(
                    "Refusing to search inside a server-internal path.",
                ));
            }

            if mode == "paths" {
                let result = search_file_entries(
                    &canonical_root,
                    &query,
                    max_results,
                    FileEntryFilter::default(),
                )
                .map_err(|e| McpToolError::new("fs_error", e.to_string()))?;

                let mut items = Vec::new();
                let mut used_bytes = 0usize;
                let mut truncated = result.truncated;
                for m in result.matches {
                    let Ok(resolved) = resolve_safe_path(&canonical_root, &m.path) else {
                        continue;
                    };
                    if internal_paths.is_internal(&resolved) {
                        continue;
                    }
                    let item = json!({
                        "path": m.path,
                        "name": m.name,
                        "isDir": m.is_dir,
                    });
                    if !push_bounded_json(&mut items, &mut used_bytes, max_bytes, item) {
                        truncated = true;
                        break;
                    }
                }
                return Ok(json!({
                    "projectId": project_id,
                    "threadId": thread_id,
                    "mode": "paths",
                    "query": query,
                    "matches": items,
                    "truncated": truncated
                }));
            }

            let result = search_files_content(
                &canonical_root,
                &query,
                max_results,
                case_sensitive,
                whole_word,
                use_regex,
            )
            .map_err(|e| McpToolError::new("fs_error", e.to_string()))?;

            let mut items = Vec::new();
            let mut used_bytes = 0usize;
            let mut truncated = result.truncated;
            for m in result.matches {
                let Ok(resolved) = resolve_safe_path(&canonical_root, &m.path) else {
                    continue;
                };
                if internal_paths.is_internal(&resolved) {
                    continue;
                }
                let item = serde_json::to_value(&m)
                    .map_err(|e| McpToolError::internal(e.to_string()))?;
                if !push_bounded_json(&mut items, &mut used_bytes, max_bytes, item) {
                    truncated = true;
                    break;
                }
            }
            let mut out = json!({
                "projectId": project_id,
                "threadId": thread_id,
                "mode": "content",
                "query": query,
                "matches": items,
                "truncated": truncated
            });
            if let Some(err) = result.regex_fallback_error {
                out["regexFallbackError"] = json!(err);
            }
            Ok(out)
        })
        .await
        .map_err(|e| McpToolError::internal(e.to_string()))?
    }
}
