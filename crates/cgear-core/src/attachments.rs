//! Disk-backed attachment storage aligned with T3 Code's `attachmentStore.ts`.
//!
//! Binary payloads (especially pasted screenshots and uploaded images) are written
//! atomically to `<data_dir>/attachments/<id>.<ext>` instead of bloating SQLite
//! `runs.attachments_json` or `turn_items.payload_json` with inline base64 blobs.

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use cgear_contracts::ChatAttachment;
use uuid::Uuid;

pub const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
const MAX_ATTACHMENT_ID_LEN: usize = 128;

#[derive(Debug, Clone)]
pub struct AttachmentStore {
    root_dir: PathBuf,
}

impl AttachmentStore {
    pub fn new(root_dir: PathBuf) -> Self {
        Self { root_dir }
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    /// Saves raw bytes atomically to disk and returns a lightweight `ChatAttachment`
    /// without `data_base64`.
    pub fn save_bytes(
        &self,
        name: &str,
        mime_type: &str,
        bytes: &[u8],
    ) -> Result<ChatAttachment> {
        if bytes.is_empty() {
            bail!("attachment payload is empty");
        }
        if bytes.len() > MAX_ATTACHMENT_BYTES {
            bail!(
                "attachment exceeds maximum allowed size of {} bytes",
                MAX_ATTACHMENT_BYTES
            );
        }

        let normalized_mime = normalize_mime_type(mime_type, name);
        let ext = infer_extension(&normalized_mime, name);
        let id = format!("att-{}-{}", Uuid::new_v4(), ext);
        let display_name = sanitize_display_name(name, &ext);

        fs::create_dir_all(&self.root_dir).with_context(|| {
            format!(
                "failed to create attachment directory {}",
                self.root_dir.display()
            )
        })?;

        let final_path = self.root_dir.join(format!("{id}.{ext}"));
        let temp_path = self.root_dir.join(format!("{id}.part"));

        fs::write(&temp_path, bytes).with_context(|| {
            format!("failed to write temporary attachment {}", temp_path.display())
        })?;
        if let Err(err) = fs::rename(&temp_path, &final_path) {
            let _ = fs::remove_file(&temp_path);
            return Err(err).with_context(|| {
                format!(
                    "failed to commit attachment {} -> {}",
                    temp_path.display(),
                    final_path.display()
                )
            });
        }

        Ok(ChatAttachment {
            id,
            name: display_name,
            mime_type: normalized_mime,
            data_base64: None,
            file_path: None,
            size_bytes: Some(bytes.len() as u64),
        })
    }

    /// Decodes a base64 string (or `data:<mime>;base64,...` data URL) and writes it to disk.
    pub fn save_base64(
        &self,
        name: &str,
        mime_type: &str,
        raw_base64: &str,
    ) -> Result<ChatAttachment> {
        let (detected_mime, payload) = strip_data_url_prefix(raw_base64);
        let effective_mime = if mime_type.trim().is_empty() {
            detected_mime.unwrap_or("application/octet-stream")
        } else {
            mime_type.trim()
        };
        let bytes = base64_decode(payload)?;
        self.save_bytes(name, effective_mime, &bytes)
    }

    /// Reads a stored attachment by ID, returning `(bytes, mime_type)`.
    pub fn read(&self, id: &str) -> Result<Option<(Vec<u8>, String)>> {
        if !is_valid_attachment_id(id) {
            bail!("invalid attachment id `{id}`");
        }
        let Some((path, ext)) = self.resolve_existing_path(id)? else {
            return Ok(None);
        };
        let bytes = fs::read(&path)
            .with_context(|| format!("failed to read attachment {}", path.display()))?;
        let mime = mime_type_for_extension(&ext).to_owned();
        Ok(Some((bytes, mime)))
    }

    /// Reads a stored attachment by ID and encodes it as base64 (for provider turns).
    pub fn read_base64(&self, id: &str) -> Result<Option<String>> {
        Ok(self.read(id)?.map(|(bytes, _)| base64_encode(&bytes)))
    }

    /// Persists any inline `data_base64` attachments to disk and strips `data_base64`
    /// before orchestration events and projections are written to SQLite.
    pub fn offload_attachments(
        &self,
        attachments: Vec<ChatAttachment>,
    ) -> Result<Vec<ChatAttachment>> {
        let mut out = Vec::with_capacity(attachments.len());
        for attachment in attachments {
            if let Some(raw) = attachment.data_base64.as_deref() {
                if !raw.trim().is_empty() {
                    let stored = self.save_base64(&attachment.name, &attachment.mime_type, raw)?;
                    out.push(stored);
                    continue;
                }
            }
            out.push(attachment);
        }
        Ok(out)
    }

    /// Re-hydrates disk-backed attachments with `data_base64` in memory right before
    /// handing a turn to a provider adapter (Pi, Codex, Antigravity).
    pub fn hydrate_attachments(&self, attachments: &[ChatAttachment]) -> Vec<ChatAttachment> {
        attachments
            .iter()
            .map(|attachment| {
                if attachment.data_base64.is_some() || attachment.file_path.is_some() {
                    return attachment.clone();
                }
                if !is_valid_attachment_id(&attachment.id) {
                    return attachment.clone();
                }
                match self.read_base64(&attachment.id) {
                    Ok(Some(data_base64)) => {
                        let mut hydrated = attachment.clone();
                        hydrated.data_base64 = Some(data_base64);
                        hydrated
                    }
                    _ => attachment.clone(),
                }
            })
            .collect()
    }

    fn resolve_existing_path(&self, id: &str) -> Result<Option<(PathBuf, String)>> {
        if !self.root_dir.exists() {
            return Ok(None);
        }
        let canonical_root = fs::canonicalize(&self.root_dir).with_context(|| {
            format!(
                "failed to canonicalize attachment directory {}",
                self.root_dir.display()
            )
        })?;

        if let Some(ext) = extension_from_id(id) {
            let candidate = self.root_dir.join(format!("{id}.{ext}"));
            if candidate.is_file() {
                let canonical = fs::canonicalize(&candidate)?;
                if canonical.starts_with(&canonical_root) {
                    return Ok(Some((canonical, ext.to_owned())));
                }
            }
        }

        let prefix = format!("{id}.");
        for entry in fs::read_dir(&self.root_dir)? {
            let entry = entry?;
            let file_name = entry.file_name();
            let Some(name_str) = file_name.to_str() else {
                continue;
            };
            let Some(ext) = name_str.strip_prefix(&prefix) else {
                continue;
            };
            if ext.is_empty() || ext == "part" || ext.contains('.') {
                continue;
            }
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let canonical = fs::canonicalize(&path)?;
            if canonical.starts_with(&canonical_root) {
                return Ok(Some((canonical, ext.to_ascii_lowercase())));
            }
        }

        Ok(None)
    }
}

pub fn is_valid_attachment_id(id: &str) -> bool {
    if id.is_empty() || id.len() > MAX_ATTACHMENT_ID_LEN {
        return false;
    }
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

fn extension_from_id(id: &str) -> Option<&str> {
    let (_, suffix) = id.rsplit_once('-')?;
    if !suffix.is_empty()
        && suffix.len() <= 10
        && suffix != "part"
        && suffix.chars().all(|ch| ch.is_ascii_alphanumeric())
    {
        Some(suffix)
    } else {
        None
    }
}

fn normalize_mime_type(mime_type: &str, name: &str) -> String {
    let trimmed = mime_type.trim().to_ascii_lowercase();
    if !trimmed.is_empty() {
        return match trimmed.as_str() {
            "image/jpg" => "image/jpeg".to_owned(),
            _ => trimmed,
        };
    }
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    mime_type_for_extension(&ext).to_owned()
}

fn infer_extension(mime_type: &str, name: &str) -> String {
    let by_mime = match mime_type {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/svg+xml" => Some("svg"),
        "image/bmp" => Some("bmp"),
        "image/avif" => Some("avif"),
        "application/pdf" => Some("pdf"),
        "application/json" => Some("json"),
        "text/markdown" => Some("md"),
        "text/plain" => Some("txt"),
        _ => None,
    };
    if let Some(ext) = by_mime {
        return ext.to_owned();
    }
    if let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) {
        let lower = ext.to_ascii_lowercase();
        if !lower.is_empty()
            && lower.len() <= 10
            && lower != "part"
            && lower.chars().all(|ch| ch.is_ascii_alphanumeric())
        {
            return lower;
        }
    }
    "bin".to_owned()
}

fn mime_type_for_extension(ext: &str) -> &'static str {
    match ext.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "pdf" => "application/pdf",
        "json" => "application/json",
        "md" => "text/markdown; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn sanitize_display_name(name: &str, ext: &str) -> String {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return format!("attachment.{ext}");
    }
    let basename = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .trim();
    if basename.is_empty() {
        format!("attachment.{ext}")
    } else {
        basename.to_owned()
    }
}

fn strip_data_url_prefix(raw: &str) -> (Option<&str>, &str) {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("data:") {
        if let Some((meta, payload)) = rest.split_once(',') {
            let mime = meta.split(';').next().map(str::trim).filter(|m| !m.is_empty());
            return (mime, payload);
        }
    }
    (None, trimmed)
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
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

pub fn base64_decode(input: &str) -> Result<Vec<u8>> {
    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if cleaned.is_empty() {
        bail!("base64 payload is empty");
    }
    if cleaned.len() % 4 != 0 {
        bail!("invalid base64 length");
    }
    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for (chunk_idx, chunk) in cleaned.chunks_exact(4).enumerate() {
        let is_last = (chunk_idx + 1) * 4 == cleaned.len();
        let v0 = decode_b64_byte(chunk[0])?;
        let v1 = decode_b64_byte(chunk[1])?;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        if (pad2 || pad3) && !is_last {
            bail!("unexpected base64 padding before end of payload");
        }
        if pad2 && !pad3 {
            bail!("invalid base64 padding");
        }
        let v2 = if pad2 { 0 } else { decode_b64_byte(chunk[2])? };
        let v3 = if pad3 { 0 } else { decode_b64_byte(chunk[3])? };

        out.push((v0 << 2) | (v1 >> 4));
        if !pad2 {
            out.push((v1 << 4) | (v2 >> 2));
        }
        if !pad3 {
            out.push((v2 << 6) | v3);
        }
    }
    Ok(out)
}

fn decode_b64_byte(byte: u8) -> Result<u8> {
    match byte {
        b'A'..=b'Z' => Ok(byte - b'A'),
        b'a'..=b'z' => Ok(byte - b'a' + 26),
        b'0'..=b'9' => Ok(byte - b'0' + 52),
        b'+' | b'-' => Ok(62),
        b'/' | b'_' => Ok(63),
        _ => bail!("invalid base64 character"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store(label: &str) -> (AttachmentStore, PathBuf) {
        let dir = std::env::temp_dir().join(format!("cgear-att-test-{label}-{}", Uuid::new_v4()));
        (AttachmentStore::new(dir.clone()), dir)
    }

    #[test]
    fn save_read_and_hydrate_roundtrip() {
        let (store, dir) = temp_store("roundtrip");
        let png_bytes = b"\x89PNG\r\n\x1a\nfake-png-payload";
        let raw_b64 = base64_encode(png_bytes);
        let data_url = format!("data:image/png;base64,{raw_b64}");

        let saved = store
            .save_base64("screenshot.png", "image/png", &data_url)
            .expect("save_base64");
        assert!(saved.id.starts_with("att-"));
        assert!(saved.id.ends_with("-png"));
        assert_eq!(saved.name, "screenshot.png");
        assert_eq!(saved.mime_type, "image/png");
        assert_eq!(saved.data_base64, None);
        assert_eq!(saved.size_bytes, Some(png_bytes.len() as u64));

        let (read_bytes, read_mime) = store
            .read(&saved.id)
            .expect("read")
            .expect("attachment present");
        assert_eq!(read_bytes, png_bytes);
        assert_eq!(read_mime, "image/png");

        let hydrated = store.hydrate_attachments(&[saved.clone()]);
        assert_eq!(hydrated.len(), 1);
        assert_eq!(hydrated[0].data_base64.as_deref(), Some(raw_b64.as_str()));

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn offload_strips_base64_and_preserves_workspace_files() {
        let (store, dir) = temp_store("offload");
        let raw_b64 = base64_encode(b"hello-image");
        let inputs = vec![
            ChatAttachment {
                id: "client-temp-1".to_owned(),
                name: "clip.webp".to_owned(),
                mime_type: "image/webp".to_owned(),
                data_base64: Some(raw_b64.clone()),
                file_path: None,
                size_bytes: Some(11),
            },
            ChatAttachment {
                id: "file-ref-1".to_owned(),
                name: "App.tsx".to_owned(),
                mime_type: "text/typescript".to_owned(),
                data_base64: None,
                file_path: Some("src/App.tsx".to_owned()),
                size_bytes: None,
            },
        ];

        let offloaded = store.offload_attachments(inputs).expect("offload");
        assert_eq!(offloaded.len(), 2);
        assert!(offloaded[0].data_base64.is_none());
        assert!(offloaded[0].id.starts_with("att-"));
        assert_eq!(offloaded[0].size_bytes, Some(11));
        assert_eq!(offloaded[1].file_path.as_deref(), Some("src/App.tsx"));

        let hydrated = store.hydrate_attachments(&offloaded);
        assert_eq!(hydrated[0].data_base64.as_deref(), Some(raw_b64.as_str()));
        assert!(hydrated[1].data_base64.is_none());

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn rejects_invalid_ids_and_traversal() {
        let (store, dir) = temp_store("traversal");
        assert!(store.read("../etc/passwd").is_err());
        assert!(store.read("foo/bar").is_err());
        assert!(store.read(".hidden").is_err());
        assert!(store.read("").is_err());
        assert_eq!(store.read("att-does-not-exist-png").expect("ok"), None);
        let _ = fs::remove_dir_all(dir);
    }
}
