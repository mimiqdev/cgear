//! Attachment encoding and workspace path verification for ACP `session/prompt` requests.

use std::fmt::Write as _;
use std::io::Read as _;
use std::path::Path;

use cgear_contracts::adapter::ProviderAdapterError;
use cgear_contracts::orchestration::ChatAttachment;
use serde_json::{Value, json};

const ACP_MAX_IMAGE_BYTES: u64 = 10 * 1024 * 1024;
const ACP_MAX_TEXT_ATTACHMENT_BYTES: u64 = 1024 * 1024;
const ACP_MAX_TOTAL_ATTACHMENT_BYTES: u64 = 50 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct AcpPromptCapabilities {
    pub image: bool,
    pub embedded_context: bool,
}

impl AcpPromptCapabilities {
    pub(crate) fn from_initialize(response: &Value) -> Self {
        let caps = response.pointer("/agentCapabilities/promptCapabilities");
        Self {
            image: caps
                .and_then(|c| c.get("image"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            embedded_context: caps
                .and_then(|c| c.get("embeddedContext"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }
    }
}

fn clean_base64_payload(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("data:")
        && let Some((_, payload)) = rest.split_once(";base64,")
    {
        return payload.trim();
    }
    trimmed
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn estimated_decoded_base64_bytes(payload: &str) -> u64 {
    let len = payload.bytes().filter(|b| !b.is_ascii_whitespace()).count() as u64;
    if len == 0 {
        return 0;
    }
    let padding = payload
        .bytes()
        .rev()
        .filter(|b| !b.is_ascii_whitespace())
        .take_while(|&b| b == b'=')
        .count() as u64;
    ((len / 4) * 3).saturating_sub(padding)
}

fn normalize_mime_type(mime_type: &str) -> String {
    mime_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn is_supported_native_image_mime(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    )
}

fn is_text_document(mime: &str, name: &str) -> bool {
    if mime.starts_with("text/")
        || matches!(
            mime,
            "application/json"
                | "application/ld+json"
                | "application/xml"
                | "application/javascript"
                | "application/typescript"
                | "application/x-yaml"
                | "application/x-sh"
        )
    {
        return true;
    }
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "txt"
            | "md"
            | "mdx"
            | "json"
            | "jsonl"
            | "yaml"
            | "yml"
            | "toml"
            | "xml"
            | "csv"
            | "tsv"
            | "js"
            | "jsx"
            | "ts"
            | "tsx"
            | "html"
            | "css"
            | "py"
            | "rs"
            | "go"
            | "java"
            | "swift"
            | "c"
            | "h"
            | "cpp"
            | "sh"
            | "sql"
            | "log"
            | "diff"
            | "patch"
    )
}

fn sanitize_attachment_name(name: &str) -> String {
    name.chars()
        .map(|ch| match ch {
            '\r' | '\n' | '\0' => ' ',
            other => other,
        })
        .collect()
}

fn resolve_verified_attachment_path(
    raw_path: &str,
    cwd: Option<&str>,
    name: &str,
) -> Result<(String, u64), ProviderAdapterError> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err(ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` has an invalid file path"
        )));
    }
    let raw = Path::new(raw_path);
    let (candidate, root_guard) = if raw.is_absolute() {
        (raw.to_path_buf(), None)
    } else {
        let Some(cwd_str) = cwd.map(str::trim).filter(|s| !s.is_empty()) else {
            return Err(ProviderAdapterError::TurnStartFailed(format!(
                "attachment `{name}` uses relative path `{trimmed}` without a working directory"
            )));
        };
        let cwd_path = Path::new(cwd_str);
        let canonical_cwd = std::fs::canonicalize(cwd_path).map_err(|err| {
            ProviderAdapterError::TurnStartFailed(format!(
                "attachment `{name}` could not resolve working directory `{cwd_str}`: {err}"
            ))
        })?;
        (cwd_path.join(raw), Some(canonical_cwd))
    };
    let canonical = std::fs::canonicalize(&candidate).map_err(|err| {
        ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` is unavailable at `{trimmed}`: {err}"
        ))
    })?;
    if let Some(root) = root_guard
        && !canonical.starts_with(&root)
    {
        return Err(ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` path `{trimmed}` escapes the workspace directory"
        )));
    }
    let meta = std::fs::metadata(&canonical).map_err(|err| {
        ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` could not be inspected at `{trimmed}`: {err}"
        ))
    })?;
    if !meta.is_file() {
        return Err(ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` path `{trimmed}` is not a regular file"
        )));
    }
    let path_str = canonical.to_str().ok_or_else(|| {
        ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` path is not valid UTF-8"
        ))
    })?;
    Ok((path_str.to_owned(), meta.len()))
}

fn file_uri_from_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len() + 8);
    out.push_str("file://");
    for &byte in path.as_bytes() {
        let safe = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/');
        if safe {
            out.push(byte as char);
        } else {
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

fn read_bounded_bytes(path: &str, limit: u64, name: &str) -> Result<Vec<u8>, ProviderAdapterError> {
    let file = std::fs::File::open(path).map_err(|err| {
        ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` could not be opened at `{path}`: {err}"
        ))
    })?;
    let mut bytes = Vec::new();
    let mut limited = file.take(limit + 1);
    limited.read_to_end(&mut bytes).map_err(|err| {
        ProviderAdapterError::TurnStartFailed(format!(
            "attachment `{name}` could not be read at `{path}`: {err}"
        ))
    })?;
    Ok(bytes)
}

fn decode_text_document(bytes: &[u8]) -> Option<String> {
    let text = if bytes.starts_with(&[0xFF, 0xFE]) {
        let rest = &bytes[2..];
        if !rest.len().is_multiple_of(2) {
            return None;
        }
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16(&units).ok()?
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        let rest = &bytes[2..];
        if !rest.len().is_multiple_of(2) {
            return None;
        }
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16(&units).ok()?
    } else {
        let utf8 = std::str::from_utf8(bytes).ok()?;
        utf8.strip_prefix('\u{FEFF}').unwrap_or(utf8).to_owned()
    };
    if text.contains('\0') {
        return None;
    }
    Some(text)
}

fn append_attachment_note(text: &mut String, name: &str, path: &str) {
    if !text.is_empty() {
        text.push_str("\n\n");
    }
    text.push_str("[Attached file: ");
    text.push_str(&sanitize_attachment_name(name));
    text.push_str(" (");
    text.push_str(path);
    text.push_str(")]");
}

pub(crate) fn build_acp_prompt_blocks(
    text: &str,
    attachments: &[ChatAttachment],
    cwd: Option<&str>,
    prompt_caps: AcpPromptCapabilities,
) -> Result<Vec<Value>, ProviderAdapterError> {
    let mut prompt_text = text.to_owned();
    let mut native_blocks = Vec::new();
    let mut total_bytes: u64 = 0;

    for attachment in attachments {
        let mime = normalize_mime_type(&attachment.mime_type);
        let effective_mime = if mime.is_empty() {
            "application/octet-stream"
        } else {
            mime.as_str()
        };
        let inline_b64 = attachment
            .data_base64
            .as_deref()
            .map(clean_base64_payload)
            .filter(|s| !s.is_empty());

        if is_supported_native_image_mime(&mime) {
            if !prompt_caps.image {
                return Err(ProviderAdapterError::TurnStartFailed(format!(
                    "ACP agent does not advertise image prompt capability for image attachment `{}`",
                    attachment.name
                )));
            }
            if let Some(payload) = inline_b64 {
                let size = estimated_decoded_base64_bytes(payload);
                if size > ACP_MAX_IMAGE_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds the {} byte limit",
                        attachment.name, ACP_MAX_IMAGE_BYTES
                    )));
                }
                if total_bytes.saturating_add(size) > ACP_MAX_TOTAL_ATTACHMENT_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds the {} byte total attachment limit",
                        attachment.name, ACP_MAX_TOTAL_ATTACHMENT_BYTES
                    )));
                }
                total_bytes = total_bytes.saturating_add(size);
                native_blocks.push(json!({
                    "type": "image",
                    "data": payload,
                    "mimeType": effective_mime,
                }));
            } else if let Some(raw_path) = attachment.file_path.as_deref() {
                let (verified, size) =
                    resolve_verified_attachment_path(raw_path, cwd, &attachment.name)?;
                if size > ACP_MAX_IMAGE_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds the {} byte limit",
                        attachment.name, ACP_MAX_IMAGE_BYTES
                    )));
                }
                if total_bytes.saturating_add(size) > ACP_MAX_TOTAL_ATTACHMENT_BYTES {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` exceeds the {} byte total attachment limit",
                        attachment.name, ACP_MAX_TOTAL_ATTACHMENT_BYTES
                    )));
                }
                let bytes =
                    read_bounded_bytes(&verified, ACP_MAX_IMAGE_BYTES, &attachment.name)?;
                let actual = bytes.len() as u64;
                if actual > ACP_MAX_IMAGE_BYTES
                    || total_bytes.saturating_add(actual) > ACP_MAX_TOTAL_ATTACHMENT_BYTES
                {
                    return Err(ProviderAdapterError::TurnStartFailed(format!(
                        "image attachment `{}` changed while reading and exceeds limits",
                        attachment.name
                    )));
                }
                total_bytes = total_bytes.saturating_add(actual);
                native_blocks.push(json!({
                    "type": "image",
                    "data": base64_encode(&bytes),
                    "mimeType": effective_mime,
                }));
            } else {
                return Err(ProviderAdapterError::TurnStartFailed(format!(
                    "image attachment `{}` is unavailable: no file path or image payload",
                    attachment.name
                )));
            }
            continue;
        }

        let Some(raw_path) = attachment.file_path.as_deref() else {
            return if inline_b64.is_some() {
                Err(ProviderAdapterError::TurnStartFailed(format!(
                    "ACP adapter does not support inline `{effective_mime}` attachment `{}` without a verified file path",
                    attachment.name
                )))
            } else {
                Err(ProviderAdapterError::TurnStartFailed(format!(
                    "attachment `{}` is unavailable: no file path or inline payload",
                    attachment.name
                )))
            };
        };

        let (verified, size) = resolve_verified_attachment_path(raw_path, cwd, &attachment.name)?;
        append_attachment_note(&mut prompt_text, &attachment.name, &verified);

        if !prompt_caps.embedded_context {
            continue;
        }

        if mime == "application/pdf" {
            if size <= ACP_MAX_TOTAL_ATTACHMENT_BYTES
                && total_bytes.saturating_add(size) <= ACP_MAX_TOTAL_ATTACHMENT_BYTES
            {
                total_bytes = total_bytes.saturating_add(size);
                native_blocks.push(json!({
                    "type": "resource_link",
                    "uri": file_uri_from_path(&verified),
                    "name": attachment.name,
                    "mimeType": "application/pdf",
                    "size": size,
                }));
            }
            continue;
        }

        if is_text_document(&mime, &attachment.name)
            && size <= ACP_MAX_TEXT_ATTACHMENT_BYTES
            && total_bytes.saturating_add(size) <= ACP_MAX_TOTAL_ATTACHMENT_BYTES
        {
            let bytes =
                read_bounded_bytes(&verified, ACP_MAX_TEXT_ATTACHMENT_BYTES, &attachment.name)?;
            let actual = bytes.len() as u64;
            if actual > ACP_MAX_TEXT_ATTACHMENT_BYTES
                || total_bytes.saturating_add(actual) > ACP_MAX_TOTAL_ATTACHMENT_BYTES
            {
                continue;
            }
            let Some(decoded) = decode_text_document(&bytes) else {
                continue;
            };
            total_bytes = total_bytes.saturating_add(actual);
            native_blocks.push(json!({
                "type": "resource",
                "resource": {
                    "uri": file_uri_from_path(&verified),
                    "mimeType": effective_mime,
                    "text": decoded,
                },
            }));
        }
    }

    let mut prompt = vec![json!({
        "type": "text",
        "text": prompt_text,
    })];
    prompt.extend(native_blocks);
    Ok(prompt)
}
