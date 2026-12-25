//! Disk-backed attachment storage aligned with T3 Code's `attachmentStore.ts`.
//!
//! Binary payloads (especially pasted screenshots and uploaded images) are written
//! atomically to `<data_dir>/attachments/<id>.<ext>` instead of bloating SQLite
//! `runs.attachments_json` or `turn_items.payload_json` with inline base64 blobs.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, bail};
use cgear_contracts::ChatAttachment;
use uuid::Uuid;

pub const MAX_ATTACHMENT_BYTES: usize = 25 * 1024 * 1024;
const MAX_ATTACHMENT_ID_LEN: usize = 128;

#[derive(Debug, Clone)]
pub struct PendingAttachmentUpload {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub size_bytes: u64,
    pub ext: String,
    pub owner_thread_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AttachmentStore {
    root_dir: PathBuf,
    pending: Arc<Mutex<HashMap<String, PendingAttachmentUpload>>>,
}

impl AttachmentStore {
    pub fn new(root_dir: PathBuf) -> Self {
        Self {
            root_dir,
            pending: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    /// Reserves a fresh attachment ID for an upcoming upload without writing bytes yet.
    pub fn reserve_upload(
        &self,
        name: &str,
        mime_type: &str,
        size_bytes: u64,
        owner_thread_id: Option<String>,
    ) -> Result<PendingAttachmentUpload> {
        if size_bytes == 0 {
            bail!("attachment sizeBytes must be greater than 0");
        }
        if size_bytes > MAX_ATTACHMENT_BYTES as u64 {
            bail!(
                "attachment exceeds maximum allowed size of {} bytes",
                MAX_ATTACHMENT_BYTES
            );
        }
        let normalized_mime = normalize_mime_type(mime_type, name);
        let ext = infer_extension(&normalized_mime, name);
        let id = format!("att-{}-{}", Uuid::new_v4(), ext);
        let display_name = sanitize_display_name(name, &ext);
        let record = PendingAttachmentUpload {
            id: id.clone(),
            name: display_name,
            mime_type: normalized_mime,
            size_bytes,
            ext,
            owner_thread_id,
        };
        self.pending
            .lock()
            .expect("pending uploads lock poisoned")
            .insert(id, record.clone());
        Ok(record)
    }

    pub fn get_pending_upload(&self, id: &str) -> Option<PendingAttachmentUpload> {
        self.pending
            .lock()
            .expect("pending uploads lock poisoned")
            .get(id)
            .cloned()
    }

    pub fn take_pending_upload(&self, id: &str) -> Option<PendingAttachmentUpload> {
        self.pending
            .lock()
            .expect("pending uploads lock poisoned")
            .remove(id)
    }

    /// Snapshot of attachment IDs currently reserved for in-flight uploads.
    pub fn pending_upload_ids(&self) -> std::collections::HashSet<String> {
        self.pending
            .lock()
            .expect("pending uploads lock poisoned")
            .keys()
            .cloned()
            .collect()
    }

    /// Saves raw bytes atomically to disk and returns a lightweight `ChatAttachment`
    /// without `data_base64`.
    pub fn save_bytes(&self, name: &str, mime_type: &str, bytes: &[u8]) -> Result<ChatAttachment> {
        let normalized_mime = normalize_mime_type(mime_type, name);
        let ext = infer_extension(&normalized_mime, name);
        let id = format!("att-{}-{}", Uuid::new_v4(), ext);
        self.save_bytes_inner(&id, &ext, name, &normalized_mime, bytes, true)
    }

    /// Saves raw bytes atomically using a caller-supplied (typically reserved) attachment ID.
    /// Fails if the ID is invalid or already exists on disk.
    pub fn save_bytes_with_id(
        &self,
        id: &str,
        name: &str,
        mime_type: &str,
        bytes: &[u8],
    ) -> Result<ChatAttachment> {
        if !is_valid_attachment_id(id) {
            bail!("invalid attachment id `{id}`");
        }
        let pending = self.get_pending_upload(id);
        let normalized_mime = if mime_type.trim().is_empty() {
            pending
                .as_ref()
                .map(|p| p.mime_type.clone())
                .unwrap_or_else(|| normalize_mime_type(mime_type, name))
        } else {
            normalize_mime_type(mime_type, name)
        };
        let ext = pending
            .as_ref()
            .map(|p| p.ext.clone())
            .or_else(|| extension_from_id(id).map(ToOwned::to_owned))
            .unwrap_or_else(|| infer_extension(&normalized_mime, name));
        if self.resolve_existing_path(id)?.is_some() {
            bail!("attachment `{id}` already exists");
        }
        let saved = self.save_bytes_inner(id, &ext, name, &normalized_mime, bytes, false)?;
        let _ = self.take_pending_upload(id);
        Ok(saved)
    }

    fn save_bytes_inner(
        &self,
        id: &str,
        ext: &str,
        name: &str,
        normalized_mime: &str,
        bytes: &[u8],
        allow_overwrite: bool,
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

        let display_name = sanitize_display_name(name, ext);

        fs::create_dir_all(&self.root_dir).with_context(|| {
            format!(
                "failed to create attachment directory {}",
                self.root_dir.display()
            )
        })?;

        let final_path = self.root_dir.join(format!("{id}.{ext}"));
        if !allow_overwrite && final_path.exists() {
            bail!("attachment `{id}` already exists");
        }
        let temp_path = self.root_dir.join(format!("{id}.part"));

        fs::write(&temp_path, bytes).with_context(|| {
            format!(
                "failed to write temporary attachment {}",
                temp_path.display()
            )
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
            id: id.to_owned(),
            name: display_name,
            mime_type: normalized_mime.to_owned(),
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

    /// Decodes a base64 string and writes it under a caller-supplied (typically reserved) ID.
    pub fn save_base64_with_id(
        &self,
        id: &str,
        name: &str,
        mime_type: &str,
        raw_base64: &str,
    ) -> Result<ChatAttachment> {
        let (detected_mime, payload) = strip_data_url_prefix(raw_base64);
        let effective_mime = if mime_type.trim().is_empty() {
            detected_mime.unwrap_or("")
        } else {
            mime_type.trim()
        };
        let bytes = base64_decode(payload)?;
        self.save_bytes_with_id(id, name, effective_mime, &bytes)
    }

    /// Removes a stored attachment file (and any pending upload reservation) by ID.
    /// Returns `Ok(true)` if either a pending reservation or stored file was deleted.
    pub fn delete(&self, id: &str) -> Result<bool> {
        if !is_valid_attachment_id(id) {
            bail!("invalid attachment id `{id}`");
        }
        let had_pending = self.take_pending_upload(id).is_some();
        let Some((path, _)) = self.resolve_existing_path(id)? else {
            return Ok(had_pending);
        };
        match fs::remove_file(&path) {
            Ok(()) => Ok(true),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(had_pending),
            Err(err) => Err(err).with_context(|| {
                format!("failed to delete attachment {}", path.display())
            }),
        }
    }

    /// Resolve the same regular file as GET without reading its contents.
    pub fn metadata(&self, id: &str) -> Result<Option<(u64, String)>> {
        if !is_valid_attachment_id(id) {
            bail!("invalid attachment id `{id}`");
        }
        let Some((path, ext)) = self.resolve_existing_path(id)? else {
            return Ok(None);
        };
        match fs::metadata(path) {
            Ok(meta) if meta.is_file() => Ok(Some((meta.len(), mime_type_for_extension(&ext).to_owned()))),
            Ok(_) => Ok(None),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err.into()),
        }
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

    /// Resolve client paths inside the workspace. Only the server's own store
    /// can supply uploaded files outside that root, via an attachment ID.
    pub(crate) fn hydrate_attachments(
        store: Option<&Self>,
        cwd: Option<&str>,
        attachments: &[ChatAttachment],
    ) -> Result<Vec<ChatAttachment>> {
        attachments
            .iter()
            .map(|item| {
                let mut ready = item.clone();
                let (path, uploaded) = if let Some(raw) = &item.file_path {
                    let root = fs::canonicalize(
                        cwd.filter(|path| !path.is_empty())
                            .context("workspace attachment requires a working directory")?,
                    )?;
                    let path = fs::canonicalize(root.join(raw)).with_context(|| {
                        format!("workspace attachment unavailable: {}", item.name)
                    })?;
                    if !path.starts_with(&root) {
                        bail!("attachment outside workspace: {}", item.name);
                    }
                    (path, false)
                } else if item.data_base64.is_some() {
                    return Ok(ready);
                } else {
                    if !is_valid_attachment_id(&item.id) {
                        bail!("invalid attachment ID for {}", item.name);
                    }
                    let (path, ext) = store
                        .context("attachment storage unavailable")?
                        .resolve_existing_path(&item.id)?
                        .with_context(|| format!("stored attachment unavailable: {}", item.name))?;
                    if ready.mime_type.trim().is_empty() {
                        ready.mime_type = mime_type_for_extension(&ext).to_owned();
                    }
                    (path, true)
                };
                let meta = fs::metadata(&path)?;
                if !meta.is_file() {
                    bail!("attachment is not a regular file: {}", item.name);
                }
                fs::File::open(&path)
                    .with_context(|| format!("cannot read attachment: {}", item.name))?;
                ready.file_path = Some(
                    path.to_str()
                        .context("non-UTF-8 attachment path")?
                        .to_owned(),
                );
                ready.size_bytes = Some(meta.len());
                let mime = ready
                    .mime_type
                    .split(';')
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_ascii_lowercase();
                if uploaded
                    && matches!(
                        mime.as_str(),
                        "image/jpeg" | "image/png" | "image/webp" | "image/gif"
                    )
                {
                    if meta.len() > MAX_ATTACHMENT_BYTES as u64 {
                        bail!("stored attachment too large: {}", item.name);
                    }
                    ready.data_base64 = Some(base64_encode(&fs::read(&path)?));
                }
                Ok(ready)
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
    let base_mime = mime_type.split(';').next().unwrap_or("").trim();
    let by_mime = match base_mime {
        "image/png" => Some("png"),
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/svg+xml" => Some("svg"),
        "image/bmp" => Some("bmp"),
        "image/avif" => Some("avif"),
        "image/x-icon" | "image/vnd.microsoft.icon" => Some("ico"),
        "video/mp4" => Some("mp4"),
        "video/webm" => Some("webm"),
        "video/quicktime" => Some("mov"),
        "audio/mpeg" => Some("mp3"),
        "audio/wav" | "audio/x-wav" | "audio/wave" => Some("wav"),
        "audio/ogg" => Some("ogg"),
        "audio/mp4" | "audio/x-m4a" => Some("m4a"),
        "audio/flac" => Some("flac"),
        "application/pdf" => Some("pdf"),
        "application/json" => Some("json"),
        "text/markdown" => Some("md"),
        "text/csv" => Some("csv"),
        "text/tab-separated-values" => Some("tsv"),
        "text/html" => Some("html"),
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
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "pdf" => "application/pdf",
        "json" => "application/json; charset=utf-8",
        "md" | "markdown" => "text/markdown; charset=utf-8",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "csv" => "text/csv; charset=utf-8",
        "tsv" => "text/tab-separated-values; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "yaml" | "yml" => "application/yaml",
        "toml" => "application/toml",
        "rs" => "text/x-rust",
        "py" => "text/x-python",
        "ts" | "tsx" => "text/typescript",
        "txt" | "log" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn sanitize_display_name(name: &str, ext: &str) -> String {
    let cleaned = name.replace(['\r', '\n', '\0'], "");
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return format!("attachment.{ext}");
    }
    let basename = trimmed.rsplit(['/', '\\']).next().unwrap_or(trimmed).trim();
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
            let mime = meta
                .split(';')
                .next()
                .map(str::trim)
                .filter(|m| !m.is_empty());
            return (mime, payload);
        }
    }
    (None, trimmed)
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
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
    let cleaned: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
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
    fn document_metadata_survives_readback() {
        let (store, dir) = temp_store("documents");
        for ext in ["docx", "xlsx", "pptx", "csv", "yaml", "toml", "rs", "ts"] {
            let name = format!("a/b\\fi\rle\n\0.{ext}");
            let saved = store.save_bytes(&name, "", b"sample").unwrap();
            assert_eq!(saved.name, format!("file.{ext}"));
            let (bytes, mime) = store.read(&saved.id).unwrap().unwrap();
            assert_eq!(bytes, b"sample");
            assert_eq!(mime, saved.mime_type);
            assert_ne!(mime, "application/octet-stream");
        }
        fs::remove_dir_all(dir).unwrap();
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

        let hydrated =
            AttachmentStore::hydrate_attachments(Some(&store), None, &[saved.clone()]).unwrap();
        assert_eq!(hydrated.len(), 1);
        assert_eq!(hydrated[0].data_base64.as_deref(), Some(raw_b64.as_str()));
        let hydrated_path = hydrated[0]
            .file_path
            .as_deref()
            .expect("hydrated image should include verified file_path");
        assert!(Path::new(hydrated_path).is_file());
        assert!(
            Path::new(hydrated_path).starts_with(fs::canonicalize(&dir).expect("canonical dir"))
        );

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn hydrate_non_image_populates_verified_path_without_base64() {
        let (store, dir) = temp_store("hydrate-doc");
        let pdf_bytes = b"%PDF-1.7\nhello world\n";
        let md_bytes = b"# Title\n\nSome notes.\n";

        let pdf = store
            .save_bytes("spec.pdf", "application/pdf", pdf_bytes)
            .expect("save pdf");
        let md = store
            .save_bytes("notes.md", "text/markdown", md_bytes)
            .expect("save md");

        let hydrated =
            AttachmentStore::hydrate_attachments(Some(&store), None, &[pdf.clone(), md.clone()])
                .unwrap();
        assert_eq!(hydrated.len(), 2);
        let canonical_dir = fs::canonicalize(&dir).expect("canonical dir");

        for (item, expected_bytes) in hydrated
            .iter()
            .zip([pdf_bytes.as_slice(), md_bytes.as_slice()])
        {
            assert_eq!(item.data_base64, None);
            let path = item.file_path.as_deref().expect("verified file_path");
            let p = Path::new(path);
            assert!(p.is_file());
            assert!(p.starts_with(&canonical_dir));
            assert_eq!(fs::read(p).expect("read hydrated file"), expected_bytes);
            assert_eq!(item.size_bytes, Some(expected_bytes.len() as u64));
        }

        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn hydrate_rejects_missing_invalid_or_escaped_files() {
        let (store, dir) = temp_store("hydrate-missing");
        let (outside_dir, outside_file) = {
            let d = std::env::temp_dir().join(format!("cgear-att-outside-{}", Uuid::new_v4()));
            fs::create_dir_all(&d).expect("mkdir outside");
            let f = d.join("secret.pdf");
            fs::write(&f, b"%PDF-secret").expect("write secret");
            (d, f)
        };

        let deleted = store
            .save_bytes("deleted.pdf", "application/pdf", b"%PDF-gone")
            .expect("save deleted");
        let deleted_path = dir.join(format!("{}.pdf", deleted.id));
        fs::remove_file(&deleted_path).expect("remove deleted");

        #[cfg(unix)]
        {
            fs::create_dir_all(&dir).expect("mkdir root");
            let link_path = dir.join("att-escaped-pdf.pdf");
            std::os::unix::fs::symlink(&outside_file, &link_path).expect("symlink");
        }

        let inputs = vec![
            deleted,
            ChatAttachment {
                id: "att-missing-pdf".to_owned(),
                name: "missing.pdf".to_owned(),
                mime_type: "application/pdf".to_owned(),
                data_base64: None,
                file_path: None,
                size_bytes: Some(12),
            },
            ChatAttachment {
                id: "../escape".to_owned(),
                name: "escape.pdf".to_owned(),
                mime_type: "application/pdf".to_owned(),
                data_base64: None,
                file_path: None,
                size_bytes: Some(12),
            },
            ChatAttachment {
                id: "att-escaped-pdf".to_owned(),
                name: "symlink.pdf".to_owned(),
                mime_type: "application/pdf".to_owned(),
                data_base64: None,
                file_path: None,
                size_bytes: Some(11),
            },
        ];

        for item in &inputs {
            assert!(
                AttachmentStore::hydrate_attachments(
                    Some(&store),
                    None,
                    std::slice::from_ref(item)
                )
                .is_err()
            );
        }
        let mut reference = inputs[0].clone();
        for path in [outside_file.to_str().unwrap(), "att-escaped-pdf.pdf", "."] {
            reference.file_path = Some(path.to_owned());
            assert!(
                AttachmentStore::hydrate_attachments(None, dir.to_str(), &[reference.clone()])
                    .is_err()
            );
        }

        let _ = fs::remove_dir_all(dir);
        let _ = fs::remove_dir_all(outside_dir);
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

        let workspace = dir.join("workspace");
        fs::create_dir_all(workspace.join("src")).unwrap();
        fs::write(workspace.join("src/App.tsx"), "hello").unwrap();
        let hydrated =
            AttachmentStore::hydrate_attachments(Some(&store), workspace.to_str(), &offloaded)
                .unwrap();
        assert_eq!(hydrated[1].size_bytes, Some(5));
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
