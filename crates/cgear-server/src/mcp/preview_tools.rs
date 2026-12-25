//! Deferred shared browser preview MCP tools (`preview_*`).
//!
//! Backed by `PreviewBrowserManager` (lazy headless Chromium + CDP bridge).

use super::*;
use crate::preview_browser::{
    ClickTarget, DEFAULT_VIEWPORT_HEIGHT, DEFAULT_VIEWPORT_WIDTH, PreviewBrowserManager,
    PreviewError, PreviewViewport, build_loopback_port_url,
};

pub(super) fn definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "preview_status",
            "description": "Report preview browser availability and active tab(s) for this thread without launching Chromium.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Preview status",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "preview_open",
            "description": "Open a preview tab for a loopback URL (or { port, path }) and sync it to PreviewPanel. Launches Chromium lazily.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "port": { "type": "integer", "minimum": 1, "maximum": 65535 },
                    "path": { "type": "string" },
                    "tabId": { "type": "string" },
                    "reuseExistingTab": { "type": "boolean" },
                    "viewport": {
                        "type": "object",
                        "properties": {
                            "width": { "type": "integer", "minimum": 200, "maximum": 4096 },
                            "height": { "type": "integer", "minimum": 200, "maximum": 4096 }
                        },
                        "additionalProperties": false
                    }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Open preview",
                "readOnlyHint": false,
                "destructiveHint": false,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "preview_navigate",
            "description": "Navigate an active preview tab (or auto-open one) to a loopback URL (or { port, path }).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "url": { "type": "string" },
                    "port": { "type": "integer", "minimum": 1, "maximum": 65535 },
                    "path": { "type": "string" },
                    "tabId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Navigate preview",
                "readOnlyHint": false,
                "destructiveHint": false,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "preview_snapshot",
            "description": "Return page text (~20 KB cap) and interactive elements with stable refs (e1, e2, ...) for the current document.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "string" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Snapshot preview page",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
        json!({
            "name": "preview_click",
            "description": "Click an element by snapshot ref (e.g. e1), CSS selector, or viewport (x, y) coordinates.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "string" },
                    "ref": { "type": "string" },
                    "selector": { "type": "string" },
                    "x": { "type": "number" },
                    "y": { "type": "number" },
                    "button": { "type": "string", "enum": ["left", "middle", "right"] },
                    "clickCount": { "type": "integer", "minimum": 1, "maximum": 3 }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Click in preview",
                "readOnlyHint": false,
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "preview_type",
            "description": "Focus an element by ref/selector (or active element) and type text, with optional clear and Enter submit.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "string" },
                    "ref": { "type": "string" },
                    "selector": { "type": "string" },
                    "text": { "type": "string" },
                    "clear": { "type": "boolean" },
                    "submit": { "type": "boolean" }
                },
                "required": ["text"],
                "additionalProperties": false
            },
            "annotations": {
                "title": "Type in preview",
                "readOnlyHint": false,
                "destructiveHint": true,
                "openWorldHint": true
            }
        }),
        json!({
            "name": "preview_screenshot",
            "description": "Capture a PNG screenshot (viewport or fullPage), store it in AttachmentStore, and return attachmentId/attachmentUrl/filePath.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "string" },
                    "fullPage": { "type": "boolean" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Screenshot preview",
                "readOnlyHint": false,
                "destructiveHint": false
            }
        }),
        json!({
            "name": "preview_console",
            "description": "Read buffered console messages, uncaught exceptions, and browser log entries for a preview tab.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tabId": { "type": "string" },
                    "level": { "type": "string", "enum": ["error", "warning", "info", "log", "debug"] },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 200 },
                    "clear": { "type": "boolean" }
                },
                "additionalProperties": false
            },
            "annotations": {
                "title": "Preview console logs",
                "readOnlyHint": true,
                "destructiveHint": false,
                "idempotentHint": true
            }
        }),
    ]
}

fn map_preview_error(err: PreviewError) -> McpToolError {
    McpToolError::new(err.code, err.message)
}

fn resolve_url_arg(args: &Value) -> Result<String, McpToolError> {
    let url = optional_str(args, &["url"])?;
    let port = optional_u64(args, &["port"])?;
    let path = optional_str(args, &["path"])?;
    match (url, port) {
        (Some(u), None) => Ok(u),
        (None, Some(p)) => {
            let port_u16 = u16::try_from(p)
                .map_err(|_| McpToolError::invalid("`port` must be between 1 and 65535."))?;
            build_loopback_port_url(port_u16, path.as_deref()).map_err(McpToolError::invalid)
        }
        (Some(_), Some(_)) => Err(McpToolError::invalid(
            "Provide either `url` or `port`, not both.",
        )),
        (None, None) => Err(McpToolError::invalid(
            "Provide `url` (http:// or https://) or `port` (loopback shorthand).",
        )),
    }
}

fn parse_viewport_arg(args: &Value) -> Result<Option<PreviewViewport>, McpToolError> {
    let Some(obj) = args.get("viewport") else {
        return Ok(None);
    };
    if obj.is_null() {
        return Ok(None);
    }
    let Some(map) = obj.as_object() else {
        return Err(McpToolError::invalid("`viewport` must be an object with width/height."));
    };
    let width = match map.get("width") {
        Some(v) => u32::try_from(
            v.as_u64()
                .ok_or_else(|| McpToolError::invalid("`viewport.width` must be a positive integer."))?,
        )
        .map_err(|_| McpToolError::invalid("`viewport.width` is out of range."))?,
        None => DEFAULT_VIEWPORT_WIDTH,
    };
    let height = match map.get("height") {
        Some(v) => u32::try_from(
            v.as_u64()
                .ok_or_else(|| McpToolError::invalid("`viewport.height` must be a positive integer."))?,
        )
        .map_err(|_| McpToolError::invalid("`viewport.height` is out of range."))?,
        None => DEFAULT_VIEWPORT_HEIGHT,
    };
    Ok(Some(PreviewViewport { width, height }))
}

impl OrchestratorMcpService {
    fn require_preview_browser(&self) -> Result<&PreviewBrowserManager, McpToolError> {
        self.preview_browser.as_ref().ok_or_else(|| {
            McpToolError::new("browser_unavailable", "Preview browser service is not configured.")
        })
    }

    fn ensure_preview_write_allowed(&self) -> Result<ThreadShell, McpToolError> {
        let caller = self.parent_thread()?;
        if caller.archived_at.is_some() {
            return Err(McpToolError::forbidden(
                "Preview write operations are not allowed on archived threads.",
            ));
        }
        if caller.link_origin.as_ref().is_some_and(|link| link.fenced) {
            return Err(McpToolError::forbidden(
                "Preview write operations are not allowed on fenced peer links.",
            ));
        }
        if let Some(reason) = cgear_core::orchestrator::check_handoff_mutation_lock(&caller) {
            return Err(McpToolError::forbidden(reason));
        }
        Ok(caller)
    }

    pub(super) async fn preview_status(&self, args: &Value) -> Result<Value, McpToolError> {
        let _caller = self.parent_thread()?;
        let manager = self.require_preview_browser()?;
        let tab_id = optional_str(args, &["tabId", "tab_id"])?;
        let status = manager
            .status(&self.scope.parent_thread_id, tab_id.as_deref())
            .await;
        serde_json::to_value(status).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) async fn preview_open(&self, args: &Value) -> Result<Value, McpToolError> {
        self.ensure_preview_write_allowed()?;
        let manager = self.require_preview_browser()?;
        let url = resolve_url_arg(args)?;
        let tab_id = optional_str(args, &["tabId", "tab_id"])?;
        let reuse = optional_bool(args, &["reuseExistingTab", "reuse_existing_tab"])?.unwrap_or(true);
        let viewport = parse_viewport_arg(args)?;
        let status = manager
            .open(
                &self.scope.parent_thread_id,
                &url,
                tab_id.as_deref(),
                reuse,
                viewport,
            )
            .await
            .map_err(map_preview_error)?;
        serde_json::to_value(status).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) async fn preview_navigate(&self, args: &Value) -> Result<Value, McpToolError> {
        self.ensure_preview_write_allowed()?;
        let manager = self.require_preview_browser()?;
        let url = resolve_url_arg(args)?;
        let tab_id = optional_str(args, &["tabId", "tab_id"])?;
        let status = manager
            .navigate(&self.scope.parent_thread_id, &url, tab_id.as_deref())
            .await
            .map_err(map_preview_error)?;
        serde_json::to_value(status).map_err(|e| McpToolError::internal(e.to_string()))
    }

    pub(super) async fn preview_snapshot(&self, args: &Value) -> Result<Value, McpToolError> {
        let _caller = self.parent_thread()?;
        let manager = self.require_preview_browser()?;
        let tab_id = optional_str(args, &["tabId", "tab_id"])?;
        manager
            .snapshot(&self.scope.parent_thread_id, tab_id.as_deref())
            .await
            .map_err(map_preview_error)
    }

    pub(super) async fn preview_click(&self, args: &Value) -> Result<Value, McpToolError> {
        self.ensure_preview_write_allowed()?;
        let manager = self.require_preview_browser()?;
        let tab_id = optional_str(args, &["tabId", "tab_id"])?;
        let element_ref = optional_str(args, &["ref"])?;
        let selector = optional_str(args, &["selector"])?;
        let x = args.get("x").and_then(Value::as_f64);
        let y = args.get("y").and_then(Value::as_f64);
        let target = if let Some(r) = element_ref {
            ClickTarget::Ref(r)
        } else if let Some(s) = selector {
            ClickTarget::Selector(s)
        } else if let (Some(xv), Some(yv)) = (x, y) {
            ClickTarget::Point { x: xv, y: yv }
        } else {
            return Err(McpToolError::invalid(
                "Provide `ref`, `selector`, or both `x` and `y`.",
            ));
        };
        let button = optional_str(args, &["button"])?.unwrap_or_else(|| "left".to_owned());
        let click_count = optional_u64(args, &["clickCount", "click_count"])?.unwrap_or(1) as u32;
        manager
            .click(
                &self.scope.parent_thread_id,
                tab_id.as_deref(),
                target,
                &button,
                click_count,
            )
            .await
            .map_err(map_preview_error)
    }

    pub(super) async fn preview_type(&self, args: &Value) -> Result<Value, McpToolError> {
        self.ensure_preview_write_allowed()?;
        let manager = self.require_preview_browser()?;
        let tab_id = optional_str(args, &["tabId", "tab_id"])?;
        let element_ref = optional_str(args, &["ref"])?;
        let selector = optional_str(args, &["selector"])?;
        let text = args
            .get("text")
            .and_then(Value::as_str)
            .ok_or_else(|| McpToolError::invalid("Missing required string argument `text`."))?;
        let clear = optional_bool(args, &["clear"])?.unwrap_or(false);
        let submit = optional_bool(args, &["submit"])?.unwrap_or(false);
        manager
            .type_text(
                &self.scope.parent_thread_id,
                tab_id.as_deref(),
                element_ref.as_deref(),
                selector.as_deref(),
                text,
                clear,
                submit,
            )
            .await
            .map_err(map_preview_error)
    }

    pub(super) async fn preview_screenshot(&self, args: &Value) -> Result<Value, McpToolError> {
        let _caller = self.parent_thread()?;
        let manager = self.require_preview_browser()?;
        let store = self.attachment_store.as_ref().ok_or_else(|| {
            McpToolError::internal("AttachmentStore is not configured for preview screenshots.")
        })?;
        let tab_id = optional_str(args, &["tabId", "tab_id"])?;
        let full_page = optional_bool(args, &["fullPage", "full_page"])?.unwrap_or(false);
        manager
            .screenshot(
                &self.scope.parent_thread_id,
                tab_id.as_deref(),
                full_page,
                store,
            )
            .await
            .map_err(map_preview_error)
    }

    pub(super) async fn preview_console(&self, args: &Value) -> Result<Value, McpToolError> {
        let _caller = self.parent_thread()?;
        let manager = self.require_preview_browser()?;
        let tab_id = optional_str(args, &["tabId", "tab_id"])?;
        let level = optional_str(args, &["level"])?;
        let limit = optional_u64(args, &["limit"])?.unwrap_or(50) as usize;
        let clear = optional_bool(args, &["clear"])?.unwrap_or(false);
        manager
            .console(
                &self.scope.parent_thread_id,
                tab_id.as_deref(),
                level.as_deref(),
                limit,
                clear,
            )
            .await
            .map_err(map_preview_error)
    }
}
