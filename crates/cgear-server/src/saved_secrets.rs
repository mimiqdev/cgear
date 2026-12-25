//! Encrypted server-local saved secrets vault (`Settings → Secrets`).
//!
//! Secret values are encrypted at rest with AES-256-GCM using a 32-byte key stored at
//! `<data_dir>/secrets.key` with Unix mode `0600`.
//!
//! - `GET /api/secrets` returns metadata and a masked preview only — never plaintext.
//! - `POST /api/secrets` creates or updates a secret (re-encrypting with a fresh random nonce).
//! - `DELETE /api/secrets/{id}` removes a secret.
//! - `POST /api/threads/{thread_id}/secret-requests/{request_id}/respond` may reference
//!   `savedSecretId` to decrypt and deliver a vaulted secret directly without re-typing.
//!
//! Plaintext secret values are never logged, never stored unencrypted in SQLite, and never
//! echoed in HTTP responses or error messages.

use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::Json;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, StatusCode};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use cgear_contracts::{
    AuthScope, DeleteSavedSecretResponse, IsoDateTime, SaveSecretRequest, SavedSecretSummary,
    SavedSecretsListResponse,
};
use rusqlite::{OptionalExtension, params};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::http_ws::{ApiError, ApiResult, AppState, authenticate_with_scope};

pub const SECRETS_KEY_FILENAME: &str = "secrets.key";
pub const MAX_SECRET_NAME_CHARS: usize = 120;
pub const MAX_SECRET_ENV_VAR_CHARS: usize = 128;
pub const MAX_SECRET_DESCRIPTION_CHARS: usize = 500;
pub const MAX_SECRET_VALUE_BYTES: usize = 64 * 1024;
const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 12;

/// Server-local AES-256-GCM key cache backed by `<data_dir>/secrets.key` (`0600`).
/// When `data_dir` is `None` (in-memory tests without a state directory), uses an ephemeral
/// process-local random key.
#[derive(Clone, Default)]
pub struct SavedSecretsKey {
    inner: Arc<Mutex<Option<(Option<PathBuf>, Zeroizing<[u8; KEY_LEN]>)>>>,
}

impl SavedSecretsKey {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn load_for_dir(&self, data_dir: Option<&Path>) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
        let target_path = data_dir.map(|dir| dir.join(SECRETS_KEY_FILENAME));
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some((ref cached_path, ref key)) = *guard
            && cached_path == &target_path
        {
            return Ok(Zeroizing::new(**key));
        }

        let key = match target_path {
            Some(ref path) => load_or_create_key_file(path)?,
            None => generate_key()?,
        };
        *guard = Some((target_path, Zeroizing::new(*key)));
        Ok(key)
    }

    pub fn clear_cache(&self) {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }
}

fn generate_key() -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    let mut raw = Zeroizing::new([0u8; KEY_LEN]);
    getrandom::fill(&mut raw[..]).map_err(|e| format!("OS CSPRNG failure: {e}"))?;
    Ok(raw)
}

fn load_or_create_key_file(path: &Path) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
        && !parent.exists()
    {
        fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create secrets key directory: {e}"))?;
    }

    if path.exists() {
        return read_key_file(path);
    }

    let key = generate_key()?;
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    match opts.open(path) {
        Ok(mut file) => {
            file.write_all(&key[..])
                .map_err(|e| format!("Failed to write secrets key file: {e}"))?;
            file.sync_all()
                .map_err(|e| format!("Failed to sync secrets key file: {e}"))?;
            drop(file);
            #[cfg(unix)]
            enforce_mode_0600(path)?;
            Ok(key)
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => read_key_file(path),
        Err(err) => Err(format!("Failed to create secrets key file: {err}")),
    }
}

fn read_key_file(path: &Path) -> Result<Zeroizing<[u8; KEY_LEN]>, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("Failed to stat secrets key file: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("Secrets key path must be a regular file, not a symlink.".to_owned());
    }
    #[cfg(unix)]
    enforce_mode_0600(path)?;

    let mut file = fs::File::open(path)
        .map_err(|e| format!("Failed to open secrets key file: {e}"))?;
    let mut buf = Zeroizing::new(Vec::new());
    file.read_to_end(&mut buf)
        .map_err(|e| format!("Failed to read secrets key file: {e}"))?;
    if buf.len() != KEY_LEN {
        return Err(format!(
            "Secrets key file must be exactly {KEY_LEN} bytes (got {}).",
            buf.len()
        ));
    }
    let mut raw = Zeroizing::new([0u8; KEY_LEN]);
    raw.copy_from_slice(&buf);
    Ok(raw)
}

#[cfg(unix)]
fn enforce_mode_0600(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mode = fs::metadata(path)
        .map_err(|e| format!("Failed to read secrets key permissions: {e}"))?
        .permissions()
        .mode()
        & 0o777;
    if mode != 0o600 {
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed to set 0600 permissions on secrets key file: {e}"))?;
    }
    Ok(())
}

fn encrypt_secret(
    key: &[u8; KEY_LEN],
    secret_id: &str,
    plaintext: &str,
) -> Result<(String, String), String> {
    let mut nonce = [0u8; NONCE_LEN];
    getrandom::fill(&mut nonce).map_err(|e| format!("OS CSPRNG failure: {e}"))?;
    let cipher = Aes256Gcm::new(key.into());
    let ciphertext = cipher
        .encrypt(
            &Nonce::from(nonce),
            Payload {
                msg: plaintext.as_bytes(),
                aad: secret_id.as_bytes(),
            },
        )
        .map_err(|_| "Failed to encrypt secret value.".to_owned())?;
    Ok((B64.encode(ciphertext), B64.encode(nonce)))
}

fn decrypt_secret(
    key: &[u8; KEY_LEN],
    secret_id: &str,
    ciphertext_b64: &str,
    nonce_b64: &str,
) -> Result<Zeroizing<String>, String> {
    let ciphertext = B64
        .decode(ciphertext_b64)
        .map_err(|_| "Corrupted secret ciphertext encoding.".to_owned())?;
    let nonce_bytes = B64
        .decode(nonce_b64)
        .map_err(|_| "Corrupted secret nonce encoding.".to_owned())?;
    if nonce_bytes.len() != NONCE_LEN {
        return Err("Corrupted secret nonce length.".to_owned());
    }
    let mut nonce = [0u8; NONCE_LEN];
    nonce.copy_from_slice(&nonce_bytes);
    let cipher = Aes256Gcm::new(key.into());
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                &Nonce::from(nonce),
                Payload {
                    msg: &ciphertext,
                    aad: secret_id.as_bytes(),
                },
            )
            .map_err(|_| "Failed to decrypt secret value.".to_owned())?,
    );
    let text = String::from_utf8(plaintext.to_vec())
        .map_err(|_| "Decrypted secret value is not valid UTF-8.".to_owned())?;
    Ok(Zeroizing::new(text))
}

/// Produces a non-reversible masked preview such as `sk-••••9f2a` or `••••`.
pub fn mask_secret_preview(value: &str) -> String {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return "••••".to_owned();
    }
    if trimmed.starts_with("-----BEGIN ") {
        return "PEM••••".to_owned();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "••••".to_owned();
    }
    let suffix: String = chars[chars.len() - 4..].iter().collect();
    let known_prefixes = ["github_pat_", "xoxb-", "xoxp-", "ghp_", "gho_", "ghs_", "AKIA", "sk-"];
    for prefix in known_prefixes {
        if trimmed.starts_with(prefix) && chars.len() >= prefix.chars().count() + 8 {
            return format!("{prefix}••••{suffix}");
        }
    }
    format!("••••{suffix}")
}

fn validate_name(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("Secret name must not be empty."));
    }
    if trimmed.chars().count() > MAX_SECRET_NAME_CHARS {
        return Err(ApiError::bad_request(format!(
            "Secret name must be at most {MAX_SECRET_NAME_CHARS} characters."
        )));
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(ApiError::bad_request(
            "Secret name must not contain control characters.",
        ));
    }
    Ok(trimmed.to_owned())
}

fn validate_env_var(raw: &str) -> Result<String, ApiError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ApiError::bad_request("Environment variable name must not be empty."));
    }
    if trimmed.len() > MAX_SECRET_ENV_VAR_CHARS {
        return Err(ApiError::bad_request(format!(
            "Environment variable name must be at most {MAX_SECRET_ENV_VAR_CHARS} characters."
        )));
    }
    let mut chars = trimmed.chars();
    let first_ok = chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_');
    let rest_ok = chars.all(|c| c.is_ascii_alphanumeric() || c == '_');
    if !first_ok || !rest_ok {
        return Err(ApiError::bad_request(
            "Environment variable name must start with a letter or underscore and contain only letters, digits, and underscores.",
        ));
    }
    Ok(trimmed.to_owned())
}

fn normalize_description(raw: Option<String>) -> Result<Option<String>, ApiError> {
    let Some(desc) = raw else {
        return Ok(None);
    };
    let trimmed = desc.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_SECRET_DESCRIPTION_CHARS {
        return Err(ApiError::bad_request(format!(
            "Description must be at most {MAX_SECRET_DESCRIPTION_CHARS} characters."
        )));
    }
    Ok(Some(trimmed.to_owned()))
}

struct StoredSecretRow {
    id: String,
    name: String,
    env_var: String,
    description: Option<String>,
    ciphertext_b64: String,
    nonce_b64: String,
    created_at: String,
    updated_at: String,
}

fn load_secret_row_by_id(
    conn: &rusqlite::Connection,
    id: &str,
) -> Result<Option<StoredSecretRow>, rusqlite::Error> {
    conn.query_row(
        "SELECT id, name, env_var, description, ciphertext_b64, nonce_b64, created_at, updated_at
         FROM saved_secrets WHERE id = ?1",
        params![id],
        |row| {
            Ok(StoredSecretRow {
                id: row.get(0)?,
                name: row.get(1)?,
                env_var: row.get(2)?,
                description: row.get(3)?,
                ciphertext_b64: row.get(4)?,
                nonce_b64: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
            })
        },
    )
    .optional()
}

/// Decrypts a vaulted secret value by ID for server-internal delivery (e.g. `request_secret`).
/// Never expose the returned value in HTTP responses or logs.
pub(crate) fn decrypt_saved_secret_by_id(
    state: &AppState,
    secret_id: &str,
) -> Result<Zeroizing<String>, ApiError> {
    let id = secret_id.trim();
    if id.is_empty() {
        return Err(ApiError::bad_request("savedSecretId must not be empty."));
    }
    let row = {
        let db = state.db();
        load_secret_row_by_id(db.connection(), id)
            .map_err(|e| ApiError::internal(format!("Failed to load saved secret: {e}")))?
    }
    .ok_or_else(|| ApiError::not_found("Saved secret not found."))?;
    let key = state
        .saved_secrets_key
        .load_for_dir(state.state_dir.as_deref())
        .map_err(ApiError::internal)?;
    decrypt_secret(&key, &row.id, &row.ciphertext_b64, &row.nonce_b64).map_err(ApiError::internal)
}

/// `GET /api/secrets` — requires `AuthScope::OrchestrationRead`.
/// Returns metadata and masked previews only; never returns plaintext values.
pub(crate) async fn get_saved_secrets(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<SavedSecretsListResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;
    let rows = {
        let db = state.db();
        let mut stmt = db
            .connection()
            .prepare(
                "SELECT id, name, env_var, description, ciphertext_b64, nonce_b64, created_at, updated_at
                 FROM saved_secrets ORDER BY lower(name) ASC, id ASC",
            )
            .map_err(|e| ApiError::internal(format!("Failed to query saved secrets: {e}")))?;
        let iter = stmt
            .query_map([], |row| {
                Ok(StoredSecretRow {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    env_var: row.get(2)?,
                    description: row.get(3)?,
                    ciphertext_b64: row.get(4)?,
                    nonce_b64: row.get(5)?,
                    created_at: row.get(6)?,
                    updated_at: row.get(7)?,
                })
            })
            .map_err(|e| ApiError::internal(format!("Failed to query saved secrets: {e}")))?;
        let mut collected = Vec::new();
        for item in iter {
            collected.push(
                item.map_err(|e| ApiError::internal(format!("Failed to read saved secret: {e}")))?,
            );
        }
        collected
    };

    let key = if rows.is_empty() {
        None
    } else {
        Some(
            state
                .saved_secrets_key
                .load_for_dir(state.state_dir.as_deref())
                .map_err(ApiError::internal)?,
        )
    };

    let mut secrets = Vec::with_capacity(rows.len());
    for row in rows {
        let preview = match key.as_ref() {
            Some(k) => match decrypt_secret(k, &row.id, &row.ciphertext_b64, &row.nonce_b64) {
                Ok(plaintext) => mask_secret_preview(&plaintext),
                Err(_) => "•••• (unavailable)".to_owned(),
            },
            None => "••••".to_owned(),
        };
        secrets.push(SavedSecretSummary {
            id: row.id,
            name: row.name,
            env_var: row.env_var,
            description: row.description,
            preview,
            created_at: IsoDateTime::new(row.created_at),
            updated_at: IsoDateTime::new(row.updated_at),
        });
    }

    Ok(Json(SavedSecretsListResponse { secrets }))
}

/// `POST /api/secrets` — requires `AuthScope::OrchestrationOperate`.
/// Creates or updates a saved secret and returns only metadata + masked preview.
pub(crate) async fn post_save_secret(
    State(state): State<AppState>,
    headers: HeaderMap,
    payload: Result<Json<SaveSecretRequest>, JsonRejection>,
) -> ApiResult<SavedSecretSummary> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let Json(body) = payload.map_err(|_| {
        // Do not echo raw JSON rejection text because it could contain a plaintext secret value.
        ApiError::bad_request("Invalid saved secret request body.")
    })?;

    let name = validate_name(&body.name)?;
    let env_var = validate_env_var(&body.env_var)?;
    let description = normalize_description(body.description)?;
    let provided_id = body
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let provided_value = body
        .value
        .map(Zeroizing::new)
        .filter(|s| !s.is_empty());

    if let Some(ref value) = provided_value {
        if value.trim().is_empty() {
            return Err(ApiError::bad_request("Secret value must not be empty."));
        }
        if value.len() > MAX_SECRET_VALUE_BYTES {
            return Err(ApiError::bad_request(format!(
                "Secret value must be at most {MAX_SECRET_VALUE_BYTES} bytes."
            )));
        }
    }

    let now = IsoDateTime::now();
    let key = state
        .saved_secrets_key
        .load_for_dir(state.state_dir.as_deref())
        .map_err(ApiError::internal)?;

    let summary = {
        let db = state.db();
        let conn = db.connection();

        let existing_by_id = match provided_id {
            Some(ref id) => load_secret_row_by_id(conn, id)
                .map_err(|e| ApiError::internal(format!("Failed to load saved secret: {e}")))?,
            None => None,
        };
        let existing_by_name: Option<StoredSecretRow> = conn
            .query_row(
                "SELECT id, name, env_var, description, ciphertext_b64, nonce_b64, created_at, updated_at
                 FROM saved_secrets WHERE name = ?1",
                params![&name],
                |row| {
                    Ok(StoredSecretRow {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        env_var: row.get(2)?,
                        description: row.get(3)?,
                        ciphertext_b64: row.get(4)?,
                        nonce_b64: row.get(5)?,
                        created_at: row.get(6)?,
                        updated_at: row.get(7)?,
                    })
                },
            )
            .optional()
            .map_err(|e| ApiError::internal(format!("Failed to look up saved secret: {e}")))?;

        if let Some(ref by_id) = existing_by_id
            && let Some(ref by_name) = existing_by_name
            && by_id.id != by_name.id
        {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "secret_name_taken",
                "Another saved secret already uses that name.",
                false,
            ));
        }

        let target = existing_by_id.or(if provided_id.is_none() {
            existing_by_name
        } else {
            // Explicit id not found; check name conflict before inserting.
            if existing_by_name.is_some() {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "secret_name_taken",
                    "Another saved secret already uses that name.",
                    false,
                ));
            }
            None
        });

        match target {
            Some(existing) => {
                let (ciphertext_b64, nonce_b64, preview) = match provided_value {
                    Some(ref plaintext) => {
                        let (ct, nonce) = encrypt_secret(&key, &existing.id, plaintext)
                            .map_err(ApiError::internal)?;
                        (ct, nonce, mask_secret_preview(plaintext))
                    }
                    None => {
                        let preview = decrypt_secret(
                            &key,
                            &existing.id,
                            &existing.ciphertext_b64,
                            &existing.nonce_b64,
                        )
                        .map(|pt| mask_secret_preview(&pt))
                        .unwrap_or_else(|_| "•••• (unavailable)".to_owned());
                        (existing.ciphertext_b64, existing.nonce_b64, preview)
                    }
                };
                conn.execute(
                    "UPDATE saved_secrets
                     SET name = ?1, env_var = ?2, description = ?3, ciphertext_b64 = ?4, nonce_b64 = ?5, updated_at = ?6
                     WHERE id = ?7",
                    params![
                        &name,
                        &env_var,
                        &description,
                        &ciphertext_b64,
                        &nonce_b64,
                        now.as_str(),
                        &existing.id,
                    ],
                )
                .map_err(|e| ApiError::internal(format!("Failed to update saved secret: {e}")))?;

                SavedSecretSummary {
                    id: existing.id,
                    name,
                    env_var,
                    description,
                    preview,
                    created_at: IsoDateTime::new(existing.created_at),
                    updated_at: now,
                }
            }
            None => {
                let Some(ref plaintext) = provided_value else {
                    return Err(ApiError::bad_request("Secret value must not be empty."));
                };
                let id = provided_id.unwrap_or_else(|| Uuid::new_v4().to_string());
                let (ciphertext_b64, nonce_b64) =
                    encrypt_secret(&key, &id, plaintext).map_err(ApiError::internal)?;
                let preview = mask_secret_preview(plaintext);
                conn.execute(
                    "INSERT INTO saved_secrets (id, name, env_var, description, ciphertext_b64, nonce_b64, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        &id,
                        &name,
                        &env_var,
                        &description,
                        &ciphertext_b64,
                        &nonce_b64,
                        now.as_str(),
                        now.as_str(),
                    ],
                )
                .map_err(|e| ApiError::internal(format!("Failed to save secret: {e}")))?;

                SavedSecretSummary {
                    id,
                    name,
                    env_var,
                    description,
                    preview,
                    created_at: now.clone(),
                    updated_at: now,
                }
            }
        }
    };

    Ok(Json(summary))
}

/// `DELETE /api/secrets/{id}` — requires `AuthScope::OrchestrationOperate`.
pub(crate) async fn delete_saved_secret(
    State(state): State<AppState>,
    headers: HeaderMap,
    AxumPath(secret_id): AxumPath<String>,
) -> ApiResult<DeleteSavedSecretResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationOperate)?;
    let id = secret_id.trim();
    if id.is_empty() {
        return Err(ApiError::bad_request("Secret id must not be empty."));
    }
    let deleted = {
        let db = state.db();
        db.connection()
            .execute("DELETE FROM saved_secrets WHERE id = ?1", params![id])
            .map_err(|e| ApiError::internal(format!("Failed to delete saved secret: {e}")))?
    };
    if deleted == 0 {
        return Err(ApiError::not_found("Saved secret not found."));
    }
    Ok(Json(DeleteSavedSecretResponse {
        ok: true,
        id: id.to_owned(),
    }))
}
