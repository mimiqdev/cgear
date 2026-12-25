//! Deferred interactive HTML preview and render MCP tools (`html_preview`, `html_render`).
//!
//! Aligned with upstream T3 Code's `apps/server/src/mcp/toolkits/html/`, reusing
//! `AttachmentStore` for artifact persistence and `PreviewBrowserManager` for lazy
//! isolated headless Chromium rendering with network blocking.

use std::fs;
use std::path::{Path, PathBuf};

use cgear_core::{AttachmentStore, is_valid_attachment_id};
use serde_json::{Value, json};

use super::*;

pub const HTML_DEFAULT_WIDTH: u32 = 728;
pub const HTML_MIN_WIDTH: u32 = 240;
pub const HTML_MAX_WIDTH: u32 = 1600;
pub const HTML_DEFAULT_HEIGHT: u32 = 600;
pub const HTML_MIN_HEIGHT: u32 = 80;
pub const HTML_MAX_HEIGHT: u32 = 4000;
pub const HTML_MAX_BYTES: usize = 512_000;
pub const HTML_MAX_TITLE_CHARS: usize = 200;

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "html_preview",
            "description": "Validate and store a self-contained HTML artifact (inline `html` or jailed workspace `filePath`/`path`) in AttachmentStore and return its `previewId`, dimensions, byteLength, and a concise markdown reference for `html_render`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "html": { "type": "string", "description": "Inline HTML document (max 512000 bytes)." },
                    "filePath": { "type": "string", "description": "Workspace-relative or jailed absolute path to a .html/.htm file inside this thread's workspace root." },
                    "path": { "type": "string", "description": "Alias for `filePath`." },
                    "title": { "type": "string", "maxLength": HTML_MAX_TITLE_CHARS },
                    "width": { "type": "integer", "minimum": HTML_MIN_WIDTH, "maximum": HTML_MAX_WIDTH },
                    "height": { "type": "integer", "minimum": HTML_MIN_HEIGHT, "maximum": HTML_MAX_HEIGHT }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Preview HTML",
                "readOnlyHint": false,
                "destructiveHint": false,
                "idempotentHint": false
            }
        }),
        json!({
            "name": "html_render",
            "description": "Render a stored `previewId` (from `html_preview`) or inline `html` / jailed `filePath` to a PNG screenshot using isolated headless Chromium with external network blocked. Saves PNG to AttachmentStore and returns `attachmentId` and `imagePath`.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "previewId": { "type": "string", "description": "HTML artifact ID returned by `html_preview`." },
                    "html": { "type": "string", "description": "Inline HTML document (max 512000 bytes)." },
                    "filePath": { "type": "string", "description": "Workspace-relative or jailed absolute path to a .html/.htm file inside this thread's workspace root." },
                    "path": { "type": "string", "description": "Alias for `filePath`." },
                    "title": { "type": "string", "maxLength": HTML_MAX_TITLE_CHARS },
                    "width": { "type": "integer", "minimum": HTML_MIN_WIDTH, "maximum": HTML_MAX_WIDTH },
                    "height": { "type": "integer", "minimum": HTML_MIN_HEIGHT, "maximum": HTML_MAX_HEIGHT }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Render HTML",
                "readOnlyHint": false,
                "destructiveHint": false,
                "openWorldHint": false
            }
        }),
    ]
}

fn require_attachment_store(svc: &OrchestratorMcpService) -> Result<&AttachmentStore, McpToolError> {
    svc.attachment_store
        .as_deref()
        .ok_or_else(|| McpToolError::internal("AttachmentStore is not configured."))
}

fn sanitize_title(raw: Option<String>, fallback: &str) -> String {
    let candidate = raw
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback);
    let cleaned: String = candidate
        .chars()
        .filter(|ch| !ch.is_control())
        .take(HTML_MAX_TITLE_CHARS)
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        fallback.to_owned()
    } else {
        trimmed.to_owned()
    }
}

fn sanitize_html_filename(title: &str) -> String {
    let slug: String = title
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = slug.trim_matches('-');
    let base = if trimmed.is_empty() {
        "preview"
    } else {
        &trimmed[..trimmed.len().min(60)]
    };
    format!("{base}.html")
}

fn parse_dimensions(args: &Value) -> Result<(u32, Option<u32>), McpToolError> {
    let width = match optional_u64(args, &["width"])? {
        Some(w) => {
            if w < HTML_MIN_WIDTH as u64 || w > HTML_MAX_WIDTH as u64 {
                return Err(McpToolError::invalid(format!(
                    "`width` must be between {HTML_MIN_WIDTH} and {HTML_MAX_WIDTH}."
                )));
            }
            w as u32
        }
        None => HTML_DEFAULT_WIDTH,
    };
    let height = match optional_u64(args, &["height"])? {
        Some(h) => {
            if h < HTML_MIN_HEIGHT as u64 || h > HTML_MAX_HEIGHT as u64 {
                return Err(McpToolError::invalid(format!(
                    "`height` must be between {HTML_MIN_HEIGHT} and {HTML_MAX_HEIGHT}."
                )));
            }
            Some(h as u32)
        }
        None => None,
    };
    Ok((width, height))
}

fn is_html_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "html" | "htm"))
}

fn read_jailed_html_file(workspace_root: &str, raw_path: &str) -> Result<(String, String), McpToolError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(McpToolError::invalid("`filePath` must be a non-empty valid path."));
    }
    let root = fs::canonicalize(workspace_root).map_err(|err| {
        McpToolError::invalid(format!("Workspace root `{workspace_root}` is unavailable: {err}"))
    })?;
    let candidate = if Path::new(trimmed).is_absolute() {
        PathBuf::from(trimmed)
    } else {
        root.join(trimmed)
    };
    let canonical = fs::canonicalize(&candidate).map_err(|err| {
        McpToolError::invalid(format!("HTML file `{trimmed}` is unavailable: {err}"))
    })?;
    if !canonical.starts_with(&root) {
        return Err(McpToolError::forbidden(
            "HTML `filePath` escapes the calling thread's workspace root.",
        ));
    }
    let meta = fs::metadata(&canonical)
        .map_err(|err| McpToolError::invalid(format!("Cannot inspect `{trimmed}`: {err}")))?;
    if !meta.is_file() {
        return Err(McpToolError::invalid(format!(
            "HTML path `{trimmed}` is not a regular file."
        )));
    }
    if !is_html_extension(&canonical) {
        return Err(McpToolError::invalid(
            "HTML `filePath` must reference a `.html` or `.htm` file.",
        ));
    }
    if meta.len() == 0 {
        return Err(McpToolError::invalid("HTML file is empty."));
    }
    if meta.len() > HTML_MAX_BYTES as u64 {
        return Err(McpToolError::invalid(format!(
            "HTML file is {} bytes; maximum allowed size is {HTML_MAX_BYTES} bytes.",
            meta.len()
        )));
    }
    let bytes = fs::read(&canonical)
        .map_err(|err| McpToolError::invalid(format!("Failed to read `{trimmed}`: {err}")))?;
    let html = String::from_utf8(bytes)
        .map_err(|_| McpToolError::invalid("HTML file must be valid UTF-8."))?;
    let fallback_title = canonical
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("HTML Preview")
        .to_owned();
    Ok((html, fallback_title))
}

fn validate_inline_html(html: &str) -> Result<(), McpToolError> {
    if html.trim().is_empty() {
        return Err(McpToolError::invalid("`html` must not be empty."));
    }
    if html.len() > HTML_MAX_BYTES {
        return Err(McpToolError::invalid(format!(
            "HTML payload is {} bytes; maximum allowed size is {HTML_MAX_BYTES} bytes.",
            html.len()
        )));
    }
    Ok(())
}

impl OrchestratorMcpService {
    fn resolve_and_store_html(
        &self,
        args: &Value,
        store: &AttachmentStore,
        caller_thread_id: &ThreadId,
    ) -> Result<(String, String, String, usize), McpToolError> {
        let html_arg = args.get("html").and_then(Value::as_str);
        let file_path = optional_str(args, &["filePath", "file_path", "path"])?;
        let title_arg = optional_str(args, &["title"])?;

        let (html, fallback_title) = match (html_arg, file_path) {
            (Some(raw_html), None) => {
                validate_inline_html(raw_html)?;
                (raw_html.to_owned(), "HTML Preview".to_owned())
            }
            (None, Some(raw_path)) => {
                let workspace_root = self.resolve_workspace_root_for_mcp(caller_thread_id)?;
                read_jailed_html_file(&workspace_root, &raw_path)?
            }
            (Some(_), Some(_)) => {
                return Err(McpToolError::invalid(
                    "Pass either `html` or `filePath`, not both.",
                ));
            }
            (None, None) => {
                return Err(McpToolError::invalid(
                    "Pass either inline `html` or a jailed workspace `filePath`.",
                ));
            }
        };

        let title = sanitize_title(title_arg, &fallback_title);
        let file_name = sanitize_html_filename(&title);
        let byte_len = html.len();
        let saved = store
            .save_bytes(&file_name, "text/html", html.as_bytes())
            .map_err(|err| McpToolError::internal(format!("Failed to store HTML preview: {err}")))?;
        Ok((saved.id, title, html, byte_len))
    }

    pub(super) async fn html_preview(&self, args: &Value) -> Result<Value, McpToolError> {
        let caller = self.parent_thread()?;
        let store = require_attachment_store(self)?;
        let (width, height_opt) = parse_dimensions(args)?;
        let height = height_opt.unwrap_or(HTML_DEFAULT_HEIGHT);

        let (preview_id, title, _html, byte_len) =
            self.resolve_and_store_html(args, store, &caller.id)?;
        let attachment_url = format!("/api/attachments/{preview_id}");
        let markdown = format!("[{title}]({attachment_url})");

        Ok(json!({
            "previewId": preview_id,
            "attachmentId": preview_id,
            "attachmentUrl": attachment_url,
            "title": title,
            "byteLength": byte_len,
            "width": width,
            "height": height,
            "ready": true,
            "markdown": markdown,
        }))
    }

    pub(super) async fn html_render(&self, args: &Value) -> Result<Value, McpToolError> {
        let caller = self.parent_thread()?;
        let store = require_attachment_store(self)?;
        let manager = self.preview_browser.as_ref().ok_or_else(|| {
            McpToolError::new(
                "browser_unavailable",
                "Preview browser service is not configured for HTML rendering.",
            )
        })?;
        let (width, height_opt) = parse_dimensions(args)?;

        let preview_id_opt = optional_str(args, &["previewId", "preview_id"])?;
        let has_inline = args.get("html").and_then(Value::as_str).is_some()
            || optional_str(args, &["filePath", "file_path", "path"])?.is_some();

        let (preview_id, html) = match (preview_id_opt, has_inline) {
            (Some(pid), false) => {
                if !is_valid_attachment_id(&pid) {
                    return Err(McpToolError::invalid(format!(
                        "Invalid `previewId` `{pid}`."
                    )));
                }
                let found = store
                    .read(&pid)
                    .map_err(|err| McpToolError::invalid(err.to_string()))?;
                let Some((bytes, mime)) = found else {
                    return Err(McpToolError::not_found(format!(
                        "HTML preview `{pid}` not found."
                    )));
                };
                if !mime.starts_with("text/html") {
                    return Err(McpToolError::invalid(format!(
                        "Attachment `{pid}` is `{mime}`, expected `text/html`."
                    )));
                }
                let html = String::from_utf8(bytes)
                    .map_err(|_| McpToolError::invalid("Stored HTML preview is not valid UTF-8."))?;
                (pid, html)
            }
            (None, true) => {
                let (pid, _title, html, _byte_len) =
                    self.resolve_and_store_html(args, store, &caller.id)?;
                (pid, html)
            }
            (Some(_), true) => {
                return Err(McpToolError::invalid(
                    "Pass either `previewId` or inline `html`/`filePath`, not both.",
                ));
            }
            (None, false) => {
                return Err(McpToolError::invalid(
                    "Pass `previewId` (from `html_preview`), inline `html`, or a jailed workspace `filePath`.",
                ));
            }
        };

        let rendered = manager
            .render_html_to_png(&html, width, height_opt)
            .await
            .map_err(|err| McpToolError::new(err.code, err.message))?;

        let file_name = format!("{preview_id}-render.png");
        let saved = store
            .save_bytes(&file_name, "image/png", &rendered.png_bytes)
            .map_err(|err| McpToolError::internal(format!("Failed to save rendered PNG: {err}")))?;
        let raw_path = store.root_dir().join(format!("{}.png", saved.id));
        let image_path = fs::canonicalize(&raw_path)
            .unwrap_or(raw_path)
            .to_string_lossy()
            .into_owned();

        Ok(json!({
            "previewId": preview_id,
            "attachmentId": saved.id,
            "attachmentUrl": format!("/api/attachments/{}", saved.id),
            "imagePath": image_path,
            "width": rendered.width,
            "height": rendered.captured_height,
            "contentHeight": rendered.content_height,
            "byteLength": rendered.png_bytes.len(),
            "consoleMessages": rendered.console_messages,
        }))
    }
}
