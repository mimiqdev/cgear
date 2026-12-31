//! Self-updater for `cgear` server binaries and bundled Web UI assets.
//!
//! Fetches `SHA256SUMS` and the platform tarball (`cgear-<ver>-<target>.tar.gz`)
//! directly from GitHub Releases (or `CGEAR_RELEASE_BASE_URL` for tests and
//! self-hosted mirrors), verifies SHA256 strictly in Rust before extracting,
//! validates archive entries against path traversal and special files, and
//! atomically swaps the executable and `web/` directory with rollback on failure.

use std::fs::{self, File};
use std::io::{self, Read as _};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, OnceLock};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, bail};
pub use cgear_contracts::UpdateChannel;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const DEFAULT_RELEASE_BASE_URL: &str = "https://github.com/mimiqdev/cgear/releases";
const CHECKSUM_TIMEOUT_SECS: u64 = 30;
const ARCHIVE_TIMEOUT_SECS: u64 = 180;
const MAX_VERSION_TAG_LEN: usize = 64;
const RESTART_DELAY_MS: u64 = 1500;
const SYSTEMD_SERVICE_NAME: &str = "cgear.service";
const UPDATE_CHANNEL_FILENAME: &str = "update-channel.txt";
const RELEASE_MANIFEST_FILENAME: &str = "release-manifest.json";

static INITIAL_EXE: OnceLock<PathBuf> = OnceLock::new();

/// Caches the running executable path on first lookup so repeated updates on
/// Linux do not resolve to a `<path> (deleted)` symlink target.
pub fn current_exe_cached() -> Result<PathBuf> {
    if let Some(path) = INITIAL_EXE.get() {
        return Ok(path.clone());
    }
    let path =
        std::env::current_exe().context("failed to determine current cgear executable path")?;
    let _ = INITIAL_EXE.set(path.clone());
    Ok(path)
}

/// Normalizes a commit SHA to a lowercase 7-character short hex string.
/// Returns `None` for empty strings, `"unknown"`, strings shorter than 7 chars,
/// or non-hex values.
pub fn normalize_commit_sha(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed == "unknown" {
        return None;
    }
    if trimmed.len() < 7 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(trimmed[..7].to_owned())
}

/// Returns the embedded 7-char git SHA compiled into this binary, or `None`
/// when unavailable (`"unknown"`).
pub fn current_commit_sha() -> Option<String> {
    normalize_commit_sha(env!("CGEAR_GIT_SHA"))
}

/// Parses `"stable"` or `"nightly"` (case-insensitive, trimmed).
pub fn parse_update_channel(raw: &str) -> Result<UpdateChannel> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "stable" => Ok(UpdateChannel::Stable),
        "nightly" => Ok(UpdateChannel::Nightly),
        other => bail!("invalid update channel `{other}`; expected `stable` or `nightly`"),
    }
}

/// Loads the persisted update channel from `<data_dir>/update-channel.txt`,
/// defaulting to [`UpdateChannel::Stable`] when absent or unreadable.
pub fn load_update_channel(data_dir: Option<&Path>) -> UpdateChannel {
    let Some(dir) = data_dir else {
        return UpdateChannel::Stable;
    };
    let path = dir.join(UPDATE_CHANNEL_FILENAME);
    let Ok(contents) = fs::read_to_string(path) else {
        return UpdateChannel::Stable;
    };
    parse_update_channel(&contents).unwrap_or(UpdateChannel::Stable)
}

/// Atomically persists the selected update channel under `<data_dir>/update-channel.txt`.
pub fn save_update_channel(data_dir: &Path, channel: UpdateChannel) -> Result<()> {
    fs::create_dir_all(data_dir)
        .with_context(|| format!("failed to create data dir {}", data_dir.display()))?;
    let dest = data_dir.join(UPDATE_CHANNEL_FILENAME);
    let nonce = format!("{}-{}", std::process::id(), uuid::Uuid::new_v4().simple());
    let tmp = data_dir.join(format!(".{UPDATE_CHANNEL_FILENAME}.tmp.{nonce}"));
    let content = format!("{}\n", channel.as_str());
    if let Err(err) = fs::write(&tmp, content.as_bytes()) {
        let _ = fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("failed to write temp channel file {}", tmp.display()));
    }
    if let Err(err) = fs::rename(&tmp, &dest) {
        let _ = fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("failed to persist update channel to {}", dest.display()));
    }
    Ok(())
}

/// Metadata emitted by release CI as `release-manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseManifest {
    pub channel: UpdateChannel,
    pub tag: String,
    pub version: String,
    pub commit_sha: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_commit_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
}

/// Parses and validates `release-manifest.json`.
pub fn parse_release_manifest(bytes: &[u8]) -> Result<ReleaseManifest> {
    let mut manifest: ReleaseManifest =
        serde_json::from_slice(bytes).context("release-manifest.json is not valid JSON")?;
    let tag = manifest.tag.trim();
    if tag.is_empty() || tag.len() > MAX_VERSION_TAG_LEN || tag.contains('/') || tag.contains("..") {
        bail!("invalid tag in release-manifest.json: {:?}", manifest.tag);
    }
    if parse_semver(&manifest.version).is_none() {
        bail!("invalid version in release-manifest.json: {:?}", manifest.version);
    }
    let normalized_sha = normalize_commit_sha(&manifest.commit_sha)
        .with_context(|| format!("invalid commitSha in release-manifest.json: {:?}", manifest.commit_sha))?;
    manifest.commit_sha = normalized_sha;
    manifest.tag = tag.to_owned();
    if let Some(ref full) = manifest.full_commit_sha {
        let trimmed = full.trim().to_ascii_lowercase();
        if trimmed.is_empty() {
            manifest.full_commit_sha = None;
        } else if !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("invalid fullCommitSha in release-manifest.json: {:?}", full);
        } else {
            manifest.full_commit_sha = Some(trimmed);
        }
    }
    if let Some(ref pub_at) = manifest.published_at
        && pub_at.trim().is_empty()
    {
        manifest.published_at = None;
    }
    Ok(manifest)
}

/// Shared in-flight guard preventing concurrent remote self-update calls.
#[derive(Debug, Default)]
pub struct UpdateLock {
    in_flight: AtomicBool,
}

impl UpdateLock {
    pub fn new() -> Self {
        Self {
            in_flight: AtomicBool::new(false),
        }
    }

    pub fn try_acquire(&self) -> Option<UpdateLockGuard<'_>> {
        if self
            .in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            Some(UpdateLockGuard { lock: self })
        } else {
            None
        }
    }

    pub fn try_acquire_owned(self: &Arc<Self>) -> Option<OwnedUpdateLockGuard> {
        if self
            .in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
        {
            Some(OwnedUpdateLockGuard {
                lock: Arc::clone(self),
            })
        } else {
            None
        }
    }
}

pub struct UpdateLockGuard<'a> {
    lock: &'a UpdateLock,
}

impl Drop for UpdateLockGuard<'_> {
    fn drop(&mut self) {
        self.lock.in_flight.store(false, Ordering::Release);
    }
}

pub struct OwnedUpdateLockGuard {
    lock: Arc<UpdateLock>,
}

impl Drop for OwnedUpdateLockGuard {
    fn drop(&mut self) {
        self.lock.in_flight.store(false, Ordering::Release);
    }
}

/// Configuration for release checking and installation.
#[derive(Debug, Clone)]
pub struct UpdaterConfig {
    pub channel: UpdateChannel,
    pub base_url: String,
    pub target: String,
    pub current_version: String,
    pub current_commit_sha: Option<String>,
    pub bin_dest: PathBuf,
    pub web_dest: Option<PathBuf>,
}

impl UpdaterConfig {
    /// Builds default runtime configuration using the current executable path
    /// and optional data directory for locating the bundled `web/` folder.
    pub fn from_runtime(
        channel: UpdateChannel,
        data_dir: Option<&Path>,
        active_web_dir: Option<&Path>,
    ) -> Result<Self> {
        let bin_dest = current_exe_cached()?;
        let web_dest = resolve_update_web_dest(&bin_dest, data_dir, active_web_dir);
        Ok(Self {
            channel,
            base_url: default_release_base_url(),
            target: current_target_name()?.to_owned(),
            current_version: env!("CARGO_PKG_VERSION").to_owned(),
            current_commit_sha: current_commit_sha(),
            bin_dest,
            web_dest,
        })
    }
}

/// Resolves the release base URL from `CGEAR_RELEASE_BASE_URL` (for tests/mirrors)
/// or falls back to the official GitHub Releases endpoint.
pub fn default_release_base_url() -> String {
    if let Ok(raw) = std::env::var("CGEAR_RELEASE_BASE_URL") {
        let trimmed = raw.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_owned();
        }
    }
    DEFAULT_RELEASE_BASE_URL.to_owned()
}

/// Maps the compile-time OS/architecture to the PR #306 release tarball target.
pub fn current_target_name() -> Result<&'static str> {
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Ok("linux-x86_64")
    }
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    {
        Ok("linux-aarch64")
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Ok("macos-aarch64")
    }
    #[cfg(all(target_os = "macos", not(target_arch = "aarch64")))]
    {
        bail!(
            "unsupported macOS architecture for self-update: {} (only Apple Silicon / macos-aarch64 is supported)",
            std::env::consts::ARCH
        )
    }
    #[cfg(not(any(
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64"),
        target_os = "macos"
    )))]
    {
        bail!(
            "unsupported platform for self-update: {}-{}",
            std::env::consts::OS,
            std::env::consts::ARCH
        )
    }
}

/// Chooses which `web/` directory to update alongside `bin_dest`.
///
/// Prefers `<exe_dir>/web` when it already looks like a packaged Web UI
/// (`index.html` exists), then `<data_dir>/web` when `data_dir` is provided,
/// and finally `active_web_dir` only if it matches one of the standard install
/// layouts (so running from a dev checkout never clobbers `.nsh/out/web`).
pub fn resolve_update_web_dest(
    bin_dest: &Path,
    data_dir: Option<&Path>,
    active_web_dir: Option<&Path>,
) -> Option<PathBuf> {
    let exe_dir = bin_dest.parent();
    if let Some(dir) = exe_dir {
        let sibling_web = dir.join("web");
        if sibling_web.join("index.html").is_file() {
            return Some(sibling_web);
        }
        let share_web = dir.join("..").join("share").join("cgear").join("web");
        if share_web.join("index.html").is_file() {
            return Some(share_web);
        }
    }
    if let Some(data_dir) = data_dir {
        let data_web = data_dir.join("web");
        if data_web.join("index.html").is_file() {
            return Some(data_web);
        }
        if active_web_dir.is_none() {
            return Some(data_web);
        }
    }
    if let (Some(active), Some(dir)) = (active_web_dir, exe_dir) {
        let sibling_web = dir.join("web");
        if active == sibling_web {
            return Some(sibling_web);
        }
    }
    if let (Some(active), Some(data_dir)) = (active_web_dir, data_dir) {
        let data_web = data_dir.join("web");
        if active == data_web {
            return Some(data_web);
        }
    }
    data_dir.map(|dir| dir.join("web"))
}

/// Validates a requested release tag against `^v?[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z]+)*$`.
/// Returns `(tag_with_v, plain_version)`.
pub fn validate_version_tag(raw: &str) -> Result<(String, String)> {
    if raw.is_empty() {
        bail!("version must not be empty");
    }
    if raw.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace()) {
        bail!("version tag must not contain whitespace or control characters");
    }
    let trimmed = raw;
    if trimmed.len() > MAX_VERSION_TAG_LEN {
        bail!("version tag is too long (max {MAX_VERSION_TAG_LEN} characters)");
    }
    let plain = trimmed.strip_prefix('v').unwrap_or(trimmed);
    let (core, suffix) = match plain.find(['.', '-']) {
        Some(_) => {
            // Find the end of MAJOR.MINOR.PATCH.
            let mut dot_count = 0usize;
            let mut split_at = plain.len();
            for (idx, ch) in plain.char_indices() {
                if ch == '.' {
                    dot_count += 1;
                    if dot_count == 3 {
                        split_at = idx;
                        break;
                    }
                } else if ch == '-' {
                    split_at = idx;
                    break;
                }
            }
            (&plain[..split_at], &plain[split_at..])
        }
        None => bail!("invalid version `{trimmed}`; expected semver like v0.2.0"),
    };

    let core_parts: Vec<&str> = core.split('.').collect();
    if core_parts.len() != 3
        || core_parts
            .iter()
            .any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()))
    {
        bail!("invalid version `{trimmed}`; expected semver like v0.2.0");
    }

    if !suffix.is_empty() {
        let mut rest = suffix;
        while !rest.is_empty() {
            let Some(after_sep) = rest
                .strip_prefix('.')
                .or_else(|| rest.strip_prefix('-'))
            else {
                bail!("invalid version `{trimmed}`; unexpected suffix `{rest}`");
            };
            let next_sep = after_sep.find(['.', '-']).unwrap_or(after_sep.len());
            let ident = &after_sep[..next_sep];
            if ident.is_empty() || !ident.bytes().all(|b| b.is_ascii_alphanumeric()) {
                bail!("invalid version `{trimmed}`; expected alphanumeric suffix identifiers");
            }
            rest = &after_sep[next_sep..];
        }
    }

    Ok((format!("v{plain}"), plain.to_owned()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SemVer {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Vec<String>,
}

fn parse_semver(raw: &str) -> Option<SemVer> {
    let trimmed = raw.trim();
    let without_v = trimmed.strip_prefix('v').or_else(|| trimmed.strip_prefix('V')).unwrap_or(trimmed);
    let without_build = without_v.split('+').next()?;
    let (core, pre_str) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let pre = match pre_str {
        None => Vec::new(),
        Some("") => return None,
        Some(p) => {
            let idents: Vec<String> = p.split('.').map(ToOwned::to_owned).collect();
            if idents.iter().any(|s| s.is_empty()) {
                return None;
            }
            idents
        }
    };
    Some(SemVer {
        major,
        minor,
        patch,
        pre,
    })
}

fn compare_semver_ident(a: &str, b: &str) -> std::cmp::Ordering {
    let a_num = a.parse::<u64>().ok();
    let b_num = b.parse::<u64>().ok();
    match (a_num, b_num) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.cmp(b),
    }
}

/// Compares two semantic version strings (with optional leading `v`).
/// Returns `None` if either string is not valid semver.
pub fn compare_semver(current: &str, candidate: &str) -> Option<std::cmp::Ordering> {
    let a = parse_semver(current)?;
    let b = parse_semver(candidate)?;
    match (a.major, a.minor, a.patch).cmp(&(b.major, b.minor, b.patch)) {
        std::cmp::Ordering::Equal => {}
        ord => return Some(ord),
    }
    match (a.pre.is_empty(), b.pre.is_empty()) {
        (true, true) => Some(std::cmp::Ordering::Equal),
        (true, false) => Some(std::cmp::Ordering::Greater),
        (false, true) => Some(std::cmp::Ordering::Less),
        (false, false) => {
            for (ia, ib) in a.pre.iter().zip(b.pre.iter()) {
                match compare_semver_ident(ia, ib) {
                    std::cmp::Ordering::Equal => {}
                    ord => return Some(ord),
                }
            }
            Some(a.pre.len().cmp(&b.pre.len()))
        }
    }
}

/// Returns `true` when `candidate` is strictly newer than `current`.
pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    matches!(
        compare_semver(current, candidate),
        Some(std::cmp::Ordering::Less)
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReleaseAsset {
    pub version: String,
    pub filename: String,
    pub sha256: String,
}

/// Parses a `SHA256SUMS` file and selects the entry for `target` (and optional exact `plain_version`).
pub fn parse_sha256sums_for_target(
    content: &str,
    target: &str,
    expected_plain_version: Option<&str>,
) -> Result<ReleaseAsset> {
    let expected_name = expected_plain_version.map(|v| format!("cgear-{v}-{target}.tar.gz"));
    let suffix = format!("-{target}.tar.gz");

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut fields = trimmed.split_whitespace();
        let Some(raw_sha) = fields.next() else {
            continue;
        };
        let Some(raw_file) = fields.next() else {
            continue;
        };
        let without_star = raw_file.strip_prefix('*').unwrap_or(raw_file);
        let file = without_star.strip_prefix("./").unwrap_or(without_star);

        let matched = match expected_name.as_deref() {
            Some(want) => file == want,
            None => file.starts_with("cgear-") && file.ends_with(&suffix),
        };
        if !matched {
            continue;
        }

        if file.contains('/') || file.contains('\\') || file.contains("..") {
            bail!("refusing suspicious archive name from SHA256SUMS: {file}");
        }
        let sha256 = raw_sha.to_ascii_lowercase();
        if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("invalid SHA256 value in SHA256SUMS for {file}");
        }
        let version = file
            .strip_prefix("cgear-")
            .and_then(|s| s.strip_suffix(&suffix))
            .filter(|v| !v.is_empty())
            .with_context(|| format!("could not extract version from archive name {file}"))?
            .to_owned();
        if parse_semver(&version).is_none() {
            bail!("archive name {file} does not contain a valid semver version");
        }

        return Ok(ReleaseAsset {
            version,
            filename: file.to_owned(),
            sha256,
        });
    }

    match expected_plain_version {
        Some(v) => bail!("no release archive for version '{v}' and target '{target}' found in SHA256SUMS"),
        None => bail!("no release archive for target '{target}' found in SHA256SUMS"),
    }
}

/// Parses a `SHA256SUMS` file and returns the lowercase hex SHA256 digest for
/// an exact filename (ignoring optional `*` or `./` prefixes).
pub fn parse_sha256sums_for_filename(content: &str, filename: &str) -> Result<String> {
    if filename.is_empty()
        || filename.contains('/')
        || filename.contains('\\')
        || filename.contains("..")
    {
        bail!("refusing suspicious filename lookup in SHA256SUMS: {filename}");
    }
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut fields = trimmed.split_whitespace();
        let Some(raw_sha) = fields.next() else {
            continue;
        };
        let Some(raw_file) = fields.next() else {
            continue;
        };
        let without_star = raw_file.strip_prefix('*').unwrap_or(raw_file);
        let file = without_star.strip_prefix("./").unwrap_or(without_star);
        if file != filename {
            continue;
        }
        let sha256 = raw_sha.to_ascii_lowercase();
        if sha256.len() != 64 || !sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("invalid SHA256 value in SHA256SUMS for {file}");
        }
        return Ok(sha256);
    }
    bail!("no entry for '{filename}' found in SHA256SUMS")
}

/// Computes the lowercase hex SHA256 digest of a byte slice.
fn compute_bytes_sha256(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Computes the lowercase hex SHA256 digest of a file using streaming reads.
pub fn compute_file_sha256(path: &Path) -> Result<String> {
    let mut file = File::open(path)
        .with_context(|| format!("failed to open {} for SHA256 verification", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn release_download_dir_url(
    base_url: &str,
    channel: UpdateChannel,
    requested_version: Option<&str>,
) -> Result<(String, Option<String>, String)> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        bail!("release base URL must not be empty");
    }
    match requested_version {
        Some(raw) => {
            let (tag, plain) = validate_version_tag(raw)?;
            Ok((
                format!("{base}/download/{tag}"),
                Some(plain),
                format!("{base}/tag/{tag}"),
            ))
        }
        None => match channel {
            UpdateChannel::Stable => Ok((
                format!("{base}/latest/download"),
                None,
                format!("{base}/latest"),
            )),
            UpdateChannel::Nightly => Ok((
                format!("{base}/download/nightly"),
                None,
                format!("{base}/tag/nightly"),
            )),
        },
    }
}

fn verify_and_validate_release_manifest(
    bytes: &[u8],
    checksums_text: &str,
    channel: UpdateChannel,
    expected_tag: &str,
    expected_asset_version: &str,
) -> Result<ReleaseManifest> {
    let expected_sha = parse_sha256sums_for_filename(checksums_text, RELEASE_MANIFEST_FILENAME)
        .context("missing or invalid release-manifest.json entry in SHA256SUMS")?;
    let actual_sha = compute_bytes_sha256(bytes);
    if actual_sha != expected_sha {
        bail!(
            "SHA256 mismatch for {RELEASE_MANIFEST_FILENAME}: expected {expected_sha}, got {actual_sha}"
        );
    }
    let manifest = parse_release_manifest(bytes)?;
    if manifest.channel != channel {
        bail!(
            "release-manifest.json channel mismatch: expected `{}`, got `{}`",
            channel.as_str(),
            manifest.channel.as_str()
        );
    }
    if manifest.tag != expected_tag {
        bail!(
            "release-manifest.json tag mismatch: expected `{expected_tag}`, got `{}`",
            manifest.tag
        );
    }
    if compare_semver(&manifest.version, expected_asset_version) != Some(std::cmp::Ordering::Equal) {
        bail!(
            "release-manifest.json version mismatch: expected `{expected_asset_version}`, got `{}`",
            manifest.version
        );
    }
    Ok(manifest)
}

fn fetch_release_manifest(
    dir_url: &str,
    checksums_text: &str,
    channel: UpdateChannel,
    expected_tag: &str,
    expected_asset_version: &str,
    required: bool,
) -> Result<Option<ReleaseManifest>> {
    let manifest_url = format!("{dir_url}/{RELEASE_MANIFEST_FILENAME}");
    let bytes = match curl_download_bytes(&manifest_url, CHECKSUM_TIMEOUT_SECS) {
        Ok(b) => b,
        Err(err) if required => {
            return Err(err).context("failed to download nightly release-manifest.json");
        }
        Err(_) => return Ok(None),
    };
    if required {
        return verify_and_validate_release_manifest(
            &bytes,
            checksums_text,
            channel,
            expected_tag,
            expected_asset_version,
        )
        .map(Some);
    }
    Ok(verify_and_validate_release_manifest(
        &bytes,
        checksums_text,
        channel,
        expected_tag,
        expected_asset_version,
    )
    .ok())
}

fn is_update_available_for_channel(
    channel: UpdateChannel,
    current_version: &str,
    current_commit_sha: Option<&str>,
    candidate_version: &str,
    candidate_commit_sha: Option<&str>,
) -> bool {
    match channel {
        UpdateChannel::Stable => is_newer_version(current_version, candidate_version),
        UpdateChannel::Nightly => {
            candidate_commit_sha.is_some() && current_commit_sha != candidate_commit_sha
        }
    }
}

fn curl_download_bytes(url: &str, timeout_secs: u64) -> Result<Vec<u8>> {
    let output = Command::new("curl")
        .arg("-fsSL")
        .arg("--max-time")
        .arg(timeout_secs.to_string())
        .arg("--")
        .arg(url)
        .output()
        .with_context(|| "failed to execute `curl`; ensure curl is installed")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("failed to download {url}: {}", stderr.trim());
    }
    Ok(output.stdout)
}

fn curl_download_to_file(url: &str, dest: &Path, timeout_secs: u64) -> Result<()> {
    let output = Command::new("curl")
        .arg("-fsSL")
        .arg("--max-time")
        .arg(timeout_secs.to_string())
        .arg("-o")
        .arg(dest)
        .arg("--")
        .arg(url)
        .output()
        .with_context(|| "failed to execute `curl`; ensure curl is installed")?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("failed to download {url}: {}", stderr.trim());
    }
    Ok(())
}

/// Validates a tar archive entry path against absolute paths, parent traversal,
/// and backslashes.
pub fn validate_archive_entry_path(raw: &str) -> Result<()> {
    if raw.is_empty() {
        return Ok(());
    }
    if raw.contains('\\') || raw.contains('\0') {
        bail!("refusing unsafe archive entry path: {raw:?}");
    }
    let path = Path::new(raw);
    if path.is_absolute() {
        bail!("refusing absolute archive entry path: {raw}");
    }
    for comp in path.components() {
        match comp {
            Component::CurDir | Component::Normal(_) => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                bail!("refusing unsafe archive entry path: {raw}");
            }
        }
    }
    Ok(())
}

fn verify_and_extract_tarball(archive_path: &Path, extract_dir: &Path) -> Result<()> {
    // 1. Validate member paths with `tar -tzf`.
    let list_out = Command::new("tar")
        .arg("-tzf")
        .arg(archive_path)
        .output()
        .context("failed to execute `tar -tzf`")?;
    if !list_out.status.success() {
        bail!(
            "failed to list archive {}: {}",
            archive_path.display(),
            String::from_utf8_lossy(&list_out.stderr).trim()
        );
    }
    let listing = String::from_utf8_lossy(&list_out.stdout);
    let mut saw_entry = false;
    for line in listing.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        saw_entry = true;
        validate_archive_entry_path(trimmed)?;
    }
    if !saw_entry {
        bail!("release archive is empty");
    }

    // 2. Reject symlinks, hardlinks, FIFOs, and device nodes via `tar -tvzf`.
    let verbose_out = Command::new("tar")
        .arg("-tvzf")
        .arg(archive_path)
        .output()
        .context("failed to execute `tar -tvzf`")?;
    if !verbose_out.status.success() {
        bail!(
            "failed to inspect archive {}: {}",
            archive_path.display(),
            String::from_utf8_lossy(&verbose_out.stderr).trim()
        );
    }
    for line in String::from_utf8_lossy(&verbose_out.stdout).lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let kind = trimmed.as_bytes().first().copied().unwrap_or(b'?');
        if kind != b'-' && kind != b'd' {
            bail!("refusing archive containing non-regular entry: {trimmed}");
        }
    }

    // 3. Extract into the isolated temp directory.
    fs::create_dir_all(extract_dir)
        .with_context(|| format!("failed to create extraction dir {}", extract_dir.display()))?;
    let extract_out = Command::new("tar")
        .arg("-xzf")
        .arg(archive_path)
        .arg("-C")
        .arg(extract_dir)
        .output()
        .context("failed to execute `tar -xzf`")?;
    if !extract_out.status.success() {
        bail!(
            "failed to extract archive {}: {}",
            archive_path.display(),
            String::from_utf8_lossy(&extract_out.stderr).trim()
        );
    }
    Ok(())
}

fn find_extracted_payload(extract_dir: &Path) -> Result<(PathBuf, Option<PathBuf>)> {
    let root_bin = extract_dir.join("cgear");
    if root_bin.is_file() {
        let root_web = extract_dir.join("web");
        let web = if root_web.is_dir() {
            Some(root_web)
        } else {
            None
        };
        return Ok((root_bin, web));
    }
    for entry in fs::read_dir(extract_dir)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            let nested_bin = path.join("cgear");
            if nested_bin.is_file() {
                let nested_web = path.join("web");
                let web = if nested_web.is_dir() {
                    Some(nested_web)
                } else {
                    None
                };
                return Ok((nested_bin, web));
            }
        }
    }
    bail!("extracted archive does not contain a `cgear` binary")
}

fn copy_dir_no_symlinks(src: &Path, dst: &Path) -> Result<()> {
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let src_path = entry.path();
        let meta = fs::symlink_metadata(&src_path)?;
        let ft = meta.file_type();
        if ft.is_symlink() {
            bail!("refusing symlink inside extracted web bundle: {}", src_path.display());
        }
        let dst_path = dst.join(entry.file_name());
        if ft.is_dir() {
            copy_dir_no_symlinks(&src_path, &dst_path)?;
        } else if ft.is_file() {
            fs::copy(&src_path, &dst_path)?;
        } else {
            bail!("refusing special file inside extracted web bundle: {}", src_path.display());
        }
    }
    Ok(())
}

fn make_executable(path: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mut perms = fs::metadata(path)?.permissions();
        perms.set_mode(0o755);
        fs::set_permissions(path, perms)?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn rollback_binary_backup(
    bin_was_present: bool,
    bin_old: &Path,
    bin_dest: &Path,
) -> std::result::Result<(), String> {
    if bin_was_present && bin_old.exists() {
        fs::rename(bin_old, bin_dest).map_err(|rb_err| {
            format!(
                "failed to restore binary backup ({}) to {}: {rb_err}",
                bin_old.display(),
                bin_dest.display()
            )
        })
    } else {
        let _ = fs::remove_file(bin_dest);
        Ok(())
    }
}

/// Stages both the new binary and optional `web/` directory in their target parent
/// directories, then atomically swaps them with rollback if the `web/` swap fails.
pub fn stage_and_swap_install(
    src_bin: &Path,
    src_web: Option<&Path>,
    bin_dest: &Path,
    web_dest: Option<&Path>,
) -> Result<()> {
    if let Some(web_dir) = src_web
        && !web_dir.join("index.html").is_file()
    {
        bail!("extracted `web/` directory is missing index.html");
    }
    let bin_meta = fs::symlink_metadata(src_bin)?;
    if !bin_meta.file_type().is_file() {
        bail!("extracted `cgear` binary is not a regular file");
    }

    let bin_parent = bin_dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .with_context(|| format!("invalid binary destination {}", bin_dest.display()))?;
    fs::create_dir_all(bin_parent)?;

    let swap_web = match (src_web, web_dest) {
        (Some(s), Some(d)) => {
            let web_parent = d
                .parent()
                .filter(|p| !p.as_os_str().is_empty())
                .with_context(|| format!("invalid web destination {}", d.display()))?;
            fs::create_dir_all(web_parent)?;
            Some((s, d, web_parent))
        }
        _ => None,
    };

    let nonce = format!("{}-{}", std::process::id(), uuid::Uuid::new_v4().simple());
    let bin_tmp = bin_parent.join(format!(".cgear.tmp.{nonce}"));
    let bin_old = bin_parent.join(format!(".cgear.old.{nonce}"));
    let web_tmp = swap_web
        .as_ref()
        .map(|(_, _, parent)| parent.join(format!(".web.tmp.{nonce}")));
    let web_old = swap_web
        .as_ref()
        .map(|(_, _, parent)| parent.join(format!(".web.old.{nonce}")));

    let cleanup = |keep_bin_old: bool, keep_web_old: bool| {
        let _ = fs::remove_file(&bin_tmp);
        if !keep_bin_old {
            let _ = fs::remove_file(&bin_old);
        }
        if let Some(p) = web_tmp.as_deref() {
            let _ = fs::remove_dir_all(p);
        }
        if !keep_web_old
            && let Some(p) = web_old.as_deref()
        {
            let _ = fs::remove_dir_all(p);
        }
    };

    // 1. Stage binary and web bundle before mutating either live path.
    if let Err(err) = fs::copy(src_bin, &bin_tmp).and_then(|_| make_executable(&bin_tmp).map_err(io::Error::other)) {
        cleanup(false, false);
        return Err(err).with_context(|| format!("failed to stage new binary at {}", bin_tmp.display()));
    }

    if let (Some((src_w, _, _)), Some(tmp_w)) = (&swap_web, &web_tmp)
        && let Err(err) = copy_dir_no_symlinks(src_w, tmp_w)
    {
        cleanup(false, false);
        return Err(err).with_context(|| format!("failed to stage new Web UI at {}", tmp_w.display()));
    }

    // 2. Back up the existing binary when we also need to swap `web/`.
    let bin_was_present = bin_dest.exists();
    if swap_web.is_some() && bin_was_present {
        let backup_ok = fs::hard_link(bin_dest, &bin_old)
            .or_else(|_| fs::copy(bin_dest, &bin_old).map(|_| ()));
        if let Err(err) = backup_ok {
            cleanup(false, false);
            return Err(err).with_context(|| {
                format!("failed to back up existing binary at {}", bin_dest.display())
            });
        }
    }

    // 3. Atomically replace binary.
    if let Err(err) = fs::rename(&bin_tmp, bin_dest) {
        cleanup(false, false);
        return Err(err).with_context(|| {
            format!("failed to replace binary at {}", bin_dest.display())
        });
    }

    // 4. Atomically swap web directory; roll back binary if anything fails.
    if let (Some((_, dst_w, _)), Some(tmp_w), Some(old_w)) = (&swap_web, &web_tmp, &web_old) {
        let web_existed = dst_w.exists();
        if web_existed && let Err(err) = fs::rename(dst_w, old_w) {
            let rb_err = rollback_binary_backup(bin_was_present, &bin_old, bin_dest).err();
            cleanup(rb_err.is_some(), false);
            return Err(anyhow::Error::new(err)).with_context(|| match rb_err {
                Some(note) => format!(
                    "failed to move existing Web UI aside at {}; {note}",
                    dst_w.display()
                ),
                None => format!("failed to move existing Web UI aside at {}", dst_w.display()),
            });
        }
        if let Err(err) = fs::rename(tmp_w, dst_w) {
            let mut notes = Vec::new();
            let mut keep_web_old = false;
            if web_existed
                && old_w.exists()
                && let Err(rb_err) = fs::rename(old_w, dst_w)
            {
                keep_web_old = true;
                notes.push(format!(
                    "failed to restore Web UI backup ({}) to {}: {rb_err}",
                    old_w.display(),
                    dst_w.display()
                ));
            }
            let keep_bin_old = match rollback_binary_backup(bin_was_present, &bin_old, bin_dest) {
                Ok(()) => false,
                Err(note) => {
                    notes.push(note);
                    true
                }
            };
            cleanup(keep_bin_old, keep_web_old);
            return Err(anyhow::Error::new(err)).with_context(|| {
                if notes.is_empty() {
                    format!("failed to move new Web UI into {}", dst_w.display())
                } else {
                    format!(
                        "failed to move new Web UI into {}; {}",
                        dst_w.display(),
                        notes.join("; ")
                    )
                }
            });
        }
    }

    cleanup(false, false);
    Ok(())
}

#[cfg(target_os = "linux")]
fn is_systemd_main_pid(output_stdout: &str, current_pid: u32) -> bool {
    let trimmed = output_stdout.trim();
    !trimmed.is_empty() && trimmed != "0" && trimmed == current_pid.to_string()
}

/// Checks whether this running server process can restart itself automatically
/// (its PID matches `cgear.service`'s `MainPID`).
///
/// For the CLI (`cgear update --restart`), which runs in a separate process,
/// use [`can_restart_systemd_service`] instead.
pub fn can_self_restart() -> bool {
    #[cfg(target_os = "linux")]
    {
        let Ok(output) = Command::new("systemctl")
            .args([
                "--user",
                "show",
                "-p",
                "MainPID",
                "--value",
                SYSTEMD_SERVICE_NAME,
            ])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        else {
            return false;
        };
        if !output.status.success() {
            return false;
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        is_systemd_main_pid(&stdout, std::process::id())
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Checks whether the user's systemd `cgear.service` is currently active.
///
/// Intended for the CLI (`cgear update --restart`), which runs outside the
/// server process and therefore cannot compare `MainPID` to its own PID.
pub fn can_restart_systemd_service() -> bool {
    #[cfg(target_os = "linux")]
    {
        Command::new("systemctl")
            .args(["--user", "is-active", "--quiet", SYSTEMD_SERVICE_NAME])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

/// Restarts `cgear.service` via `systemctl --user restart cgear.service`.
pub fn restart_systemd_service() -> Result<()> {
    let output = Command::new("systemctl")
        .args(["--user", "restart", SYSTEMD_SERVICE_NAME])
        .output()
        .context("failed to execute `systemctl --user restart cgear.service`")?;
    if !output.status.success() {
        bail!(
            "systemctl --user restart {SYSTEMD_SERVICE_NAME} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(())
}

fn schedule_delayed_restart_with<F>(
    guard: OwnedUpdateLockGuard,
    delay: Duration,
    restart_fn: F,
) -> Result<()>
where
    F: FnOnce() -> Result<()> + Send + 'static,
{
    std::thread::Builder::new()
        .name("cgear-delayed-restart".to_owned())
        .spawn(move || {
            let _guard = guard;
            std::thread::sleep(delay);
            if let Err(err) = restart_fn() {
                tracing::warn!(error = %err, "delayed service restart failed");
            }
        })
        .context("failed to schedule delayed service restart")?;
    Ok(())
}

/// Schedules a 1.5s delayed restart so the HTTP response finishes flushing first.
///
/// Keeps `guard` held across the grace window and until the restart command
/// finishes or fails, rejecting concurrent update requests with 409 Conflict.
pub fn schedule_delayed_restart(guard: OwnedUpdateLockGuard) -> Result<()> {
    schedule_delayed_restart_with(
        guard,
        Duration::from_millis(RESTART_DELAY_MS),
        restart_systemd_service,
    )
}

/// Outcome of a check-only update probe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckUpdateResult {
    pub channel: UpdateChannel,
    pub current_version: String,
    pub current_commit_sha: Option<String>,
    pub latest_version: Option<String>,
    pub latest_commit_sha: Option<String>,
    pub update_available: bool,
    pub release_url: Option<String>,
    pub published_at: Option<String>,
    pub can_self_restart: bool,
    pub target: String,
    pub asset: ReleaseAsset,
}

/// Checks `SHA256SUMS` (and `release-manifest.json`) at the configured release base URL
/// without downloading the archive.
pub fn check_for_update_blocking(
    config: &UpdaterConfig,
    requested_version: Option<&str>,
) -> Result<CheckUpdateResult> {
    let effective_channel = if requested_version.is_some() {
        UpdateChannel::Stable
    } else {
        config.channel
    };
    let (dir_url, plain_version, default_release_url) =
        release_download_dir_url(&config.base_url, effective_channel, requested_version)?;
    let checksums_url = format!("{dir_url}/SHA256SUMS");
    let checksums_bytes = curl_download_bytes(&checksums_url, CHECKSUM_TIMEOUT_SECS)?;
    let checksums_text = String::from_utf8(checksums_bytes)
        .context("SHA256SUMS response is not valid UTF-8")?;
    let asset = parse_sha256sums_for_target(
        &checksums_text,
        &config.target,
        plain_version.as_deref(),
    )?;
    let manifest_required =
        requested_version.is_none() && effective_channel == UpdateChannel::Nightly;
    let expected_tag = match &plain_version {
        Some(v) => format!("v{v}"),
        None if effective_channel == UpdateChannel::Nightly => "nightly".to_owned(),
        None => format!("v{}", asset.version),
    };
    let manifest = fetch_release_manifest(
        &dir_url,
        &checksums_text,
        effective_channel,
        &expected_tag,
        &asset.version,
        manifest_required,
    )?;
    let latest_commit_sha = manifest.as_ref().map(|m| m.commit_sha.clone());
    let published_at = manifest.as_ref().and_then(|m| m.published_at.clone());
    let update_available = is_update_available_for_channel(
        effective_channel,
        &config.current_version,
        config.current_commit_sha.as_deref(),
        &asset.version,
        latest_commit_sha.as_deref(),
    );
    let release_url = if requested_version.is_none() && effective_channel == UpdateChannel::Stable {
        let base = config.base_url.trim().trim_end_matches('/');
        format!("{base}/tag/v{}", asset.version)
    } else {
        default_release_url
    };
    Ok(CheckUpdateResult {
        channel: effective_channel,
        current_version: config.current_version.clone(),
        current_commit_sha: config.current_commit_sha.clone(),
        latest_version: Some(asset.version.clone()),
        latest_commit_sha,
        update_available,
        release_url: Some(release_url),
        published_at,
        can_self_restart: can_self_restart(),
        target: config.target.clone(),
        asset,
    })
}

/// Outcome of applying an update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PerformUpdateResult {
    pub channel: UpdateChannel,
    pub previous_version: String,
    pub previous_commit_sha: Option<String>,
    pub target_version: String,
    pub target_commit_sha: Option<String>,
    pub updated: bool,
    pub web_updated: bool,
    pub sha256: String,
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self> {
        let path = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&path)?;
        Ok(Self(path))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Downloads, strictly verifies SHA256, safely extracts, and atomically installs
/// the requested (or latest) release tarball.
pub fn perform_update_blocking(
    config: &UpdaterConfig,
    requested_version: Option<&str>,
) -> Result<PerformUpdateResult> {
    let effective_channel = if requested_version.is_some() {
        UpdateChannel::Stable
    } else {
        config.channel
    };
    let (dir_url, plain_version, _release_url) =
        release_download_dir_url(&config.base_url, effective_channel, requested_version)?;
    let checksums_url = format!("{dir_url}/SHA256SUMS");
    let checksums_bytes = curl_download_bytes(&checksums_url, CHECKSUM_TIMEOUT_SECS)?;
    let checksums_text = String::from_utf8(checksums_bytes)
        .context("SHA256SUMS response is not valid UTF-8")?;
    let asset = parse_sha256sums_for_target(
        &checksums_text,
        &config.target,
        plain_version.as_deref(),
    )?;
    let manifest_required =
        requested_version.is_none() && effective_channel == UpdateChannel::Nightly;
    let expected_tag = match &plain_version {
        Some(v) => format!("v{v}"),
        None if effective_channel == UpdateChannel::Nightly => "nightly".to_owned(),
        None => format!("v{}", asset.version),
    };
    let manifest = fetch_release_manifest(
        &dir_url,
        &checksums_text,
        effective_channel,
        &expected_tag,
        &asset.version,
        manifest_required,
    )?;
    let target_commit_sha = manifest.as_ref().map(|m| m.commit_sha.clone());

    // When checking latest/nightly (no explicit version pin), skip download if already up to date.
    if requested_version.is_none()
        && !is_update_available_for_channel(
            effective_channel,
            &config.current_version,
            config.current_commit_sha.as_deref(),
            &asset.version,
            target_commit_sha.as_deref(),
        )
    {
        return Ok(PerformUpdateResult {
            channel: effective_channel,
            previous_version: config.current_version.clone(),
            previous_commit_sha: config.current_commit_sha.clone(),
            target_version: asset.version,
            target_commit_sha,
            updated: false,
            web_updated: false,
            sha256: asset.sha256,
        });
    }

    let tmp = TempDirGuard::new("cgear-update")?;
    let archive_path = tmp.path().join(&asset.filename);
    let archive_url = format!("{dir_url}/{}", asset.filename);
    curl_download_to_file(&archive_url, &archive_path, ARCHIVE_TIMEOUT_SECS)?;

    let actual_sha = compute_file_sha256(&archive_path)?;
    if actual_sha != asset.sha256 {
        bail!(
            "SHA256 mismatch for {}: expected {}, got {}",
            asset.filename,
            asset.sha256,
            actual_sha
        );
    }

    let extract_dir = tmp.path().join("extract");
    verify_and_extract_tarball(&archive_path, &extract_dir)?;
    let (src_bin, src_web) = find_extracted_payload(&extract_dir)?;
    let web_updated = src_web.is_some() && config.web_dest.is_some();

    stage_and_swap_install(
        &src_bin,
        src_web.as_deref(),
        &config.bin_dest,
        config.web_dest.as_deref(),
    )?;

    Ok(PerformUpdateResult {
        channel: effective_channel,
        previous_version: config.current_version.clone(),
        previous_commit_sha: config.current_commit_sha.clone(),
        target_version: asset.version,
        target_commit_sha,
        updated: true,
        web_updated,
        sha256: actual_sha,
    })
}

pub async fn check_for_update(
    config: UpdaterConfig,
    requested_version: Option<String>,
) -> Result<CheckUpdateResult> {
    tokio::task::spawn_blocking(move || {
        check_for_update_blocking(&config, requested_version.as_deref())
    })
    .await
    .context("update check task panicked")?
}

pub async fn perform_update(
    config: UpdaterConfig,
    requested_version: Option<String>,
) -> Result<PerformUpdateResult> {
    tokio::task::spawn_blocking(move || {
        perform_update_blocking(&config, requested_version.as_deref())
    })
    .await
    .context("update install task panicked")?
}

/// Checks whether a test or caller should skip invoking `systemctl` during restarts.
/// Always `true` in production; tests can construct `AppState` with custom overrides
/// so POST /api/server/update returns `restarting` without restarting the host's live `cgear.service`.
#[derive(Debug, Clone)]
pub struct SelfUpdatePolicy {
    pub base_url: Option<String>,
    pub target: Option<String>,
    pub current_commit_sha: Option<String>,
    pub bin_dest: Option<PathBuf>,
    pub web_dest: Option<PathBuf>,
    pub force_can_self_restart: Option<bool>,
    pub spawn_restart: bool,
}

impl Default for SelfUpdatePolicy {
    fn default() -> Self {
        Self {
            base_url: None,
            target: None,
            current_commit_sha: None,
            bin_dest: None,
            web_dest: None,
            force_can_self_restart: None,
            spawn_restart: true,
        }
    }
}

impl SelfUpdatePolicy {
    pub fn resolve_config(
        &self,
        channel: UpdateChannel,
        current_version: &str,
        data_dir: Option<&Path>,
        active_web_dir: Option<&Path>,
    ) -> Result<UpdaterConfig> {
        let bin_dest = match &self.bin_dest {
            Some(p) => p.clone(),
            None => current_exe_cached()?,
        };
        let web_dest = match &self.web_dest {
            Some(p) => Some(p.clone()),
            None => resolve_update_web_dest(&bin_dest, data_dir, active_web_dir),
        };
        let base_url = self
            .base_url
            .clone()
            .unwrap_or_else(default_release_base_url);
        let target = match &self.target {
            Some(t) => t.clone(),
            None => current_target_name()?.to_owned(),
        };
        let current_commit_sha = self
            .current_commit_sha
            .clone()
            .or_else(current_commit_sha);
        Ok(UpdaterConfig {
            channel,
            base_url,
            target,
            current_version: current_version.to_owned(),
            current_commit_sha,
            bin_dest,
            web_dest,
        })
    }

    pub fn can_self_restart(&self) -> bool {
        self.force_can_self_restart.unwrap_or_else(can_self_restart)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_version_tag_accepts_semver_and_rejects_injection() {
        assert_eq!(
            validate_version_tag("v0.2.0").unwrap(),
            ("v0.2.0".to_owned(), "0.2.0".to_owned())
        );
        assert_eq!(
            validate_version_tag("0.2.0").unwrap(),
            ("v0.2.0".to_owned(), "0.2.0".to_owned())
        );
        assert_eq!(
            validate_version_tag("v1.2.3-rc.1").unwrap(),
            ("v1.2.3-rc.1".to_owned(), "1.2.3-rc.1".to_owned())
        );
        for bad in [
            "",
            "latest",
            "v0.2",
            "v0.2.0/../../etc",
            "https://evil.example/v0.2.0",
            "v0.2.0;rm -rf /",
            "v0.2.0\n",
            "v0.2.0-",
            "v0.2.0..",
        ] {
            assert!(validate_version_tag(bad).is_err(), "expected error for {bad:?}");
        }
    }

    #[test]
    fn semver_comparison_handles_prerelease_and_numeric_order() {
        assert!(is_newer_version("0.1.0", "0.2.0"));
        assert!(is_newer_version("v0.1.0", "v0.1.1"));
        assert!(is_newer_version("0.1.9", "0.1.10"));
        assert!(is_newer_version("0.2.0-rc.1", "0.2.0"));
        assert!(is_newer_version("0.2.0-alpha.2", "0.2.0-alpha.10"));
        assert!(!is_newer_version("0.2.0", "0.2.0"));
        assert!(!is_newer_version("0.2.0", "0.1.9"));
        assert!(!is_newer_version("0.2.0", "0.2.0-rc.1"));
        assert!(!is_newer_version("0.1.0", "not-semver"));
    }

    #[test]
    fn parse_sha256sums_selects_target_and_rejects_bad_entries() {
        let sha = "a".repeat(64);
        let sums = format!(
            "{sha}  cgear-0.2.0-linux-aarch64.tar.gz\n\
             {sha} *./cgear-0.2.0-linux-x86_64.tar.gz\n\
             {sha}  C-Gear-0.2.0-arm64.dmg\n"
        );
        let asset = parse_sha256sums_for_target(&sums, "linux-x86_64", None).unwrap();
        assert_eq!(asset.version, "0.2.0");
        assert_eq!(asset.filename, "cgear-0.2.0-linux-x86_64.tar.gz");
        assert_eq!(asset.sha256, sha);

        let exact = parse_sha256sums_for_target(&sums, "linux-aarch64", Some("0.2.0")).unwrap();
        assert_eq!(exact.filename, "cgear-0.2.0-linux-aarch64.tar.gz");

        assert!(parse_sha256sums_for_target(&sums, "macos-aarch64", None).is_err());
        assert!(parse_sha256sums_for_target(&sums, "linux-x86_64", Some("0.3.0")).is_err());

        let bad_sha = "zzzz  cgear-0.2.0-linux-x86_64.tar.gz\n";
        assert!(parse_sha256sums_for_target(bad_sha, "linux-x86_64", None).is_err());

        let bad_path = format!("{sha}  ../cgear-0.2.0-linux-x86_64.tar.gz\n");
        assert!(parse_sha256sums_for_target(&bad_path, "linux-x86_64", None).is_err());
    }

    #[test]
    fn validate_archive_entry_path_blocks_traversal() {
        assert!(validate_archive_entry_path("cgear").is_ok());
        assert!(validate_archive_entry_path("./web/index.html").is_ok());
        assert!(validate_archive_entry_path("cgear-0.2.0/web/app.js").is_ok());
        assert!(validate_archive_entry_path("/etc/passwd").is_err());
        assert!(validate_archive_entry_path("../evil").is_err());
        assert!(validate_archive_entry_path("web/../../evil").is_err());
        assert!(validate_archive_entry_path("web\\index.html").is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn systemd_main_pid_matches_only_current_process() {
        assert!(is_systemd_main_pid("12345\n", 12345));
        assert!(is_systemd_main_pid("42", 42));
        assert!(!is_systemd_main_pid("12346\n", 12345));
        assert!(!is_systemd_main_pid("0\n", 12345));
        assert!(!is_systemd_main_pid("\n", 12345));
        assert!(!is_systemd_main_pid("", 0));
    }

    #[test]
    fn rollback_binary_backup_preserves_backup_on_restore_failure() {
        let dir = TempDirGuard::new("cgear-updater-rollback-test").expect("create temp dir");
        let bin_old = dir.path().join(".cgear.old.test");
        let bin_dest = dir.path().join("cgear");
        fs::write(&bin_old, b"original-binary").expect("write backup");
        // Replacing a file over a directory fails on Unix (EISDIR/ENOTDIR).
        fs::create_dir_all(&bin_dest).expect("create blocking dir");

        let err = rollback_binary_backup(true, &bin_old, &bin_dest)
            .expect_err("expected rename over directory to fail");
        assert!(
            err.contains(&bin_old.display().to_string()),
            "expected backup path in error message, got: {err}"
        );
        assert!(bin_old.is_file(), "backup must be preserved when restore fails");
        assert_eq!(fs::read(&bin_old).unwrap(), b"original-binary");
    }

    #[test]
    fn owned_update_lock_guard_holds_until_dropped() {
        let lock = Arc::new(UpdateLock::new());
        let owned = lock.try_acquire_owned().expect("first acquire succeeds");
        assert!(lock.try_acquire().is_none(), "concurrent acquire must fail");
        assert!(
            lock.try_acquire_owned().is_none(),
            "concurrent owned acquire must fail"
        );
        let lock_for_thread = Arc::clone(&lock);
        let handle = std::thread::spawn(move || {
            let _guard = owned;
            assert!(lock_for_thread.try_acquire().is_none());
        });
        handle.join().expect("thread join");
        assert!(
            lock.try_acquire_owned().is_some(),
            "lock must be released after owned guard drops"
        );
    }

    #[test]
    fn schedule_delayed_restart_holds_lock_until_restart_completes() {
        let lock = Arc::new(UpdateLock::new());
        let guard = lock.try_acquire_owned().expect("acquire lock");
        let (tx, rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();

        schedule_delayed_restart_with(guard, Duration::from_millis(60), move || {
            tx.send(()).expect("signal restart start");
            std::thread::sleep(Duration::from_millis(40));
            done_tx.send(()).expect("signal restart finish");
            Ok(())
        })
        .expect("schedule delayed restart");

        // Lock must remain held during the grace delay.
        assert!(
            lock.try_acquire().is_none(),
            "lock must remain held during delayed restart grace window"
        );
        rx.recv_timeout(Duration::from_secs(2))
            .expect("restart callback should run");
        // Lock must still be held while the restart callback is executing.
        assert!(
            lock.try_acquire().is_none(),
            "lock must remain held while restart executes"
        );
        done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("restart callback should finish");

        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while lock.try_acquire().is_none() {
            assert!(
                std::time::Instant::now() < deadline,
                "lock must be released after delayed restart completes"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn normalize_commit_sha_accepts_hex_and_rejects_unknown() {
        assert_eq!(normalize_commit_sha("CD85DC8"), Some("cd85dc8".to_owned()));
        assert_eq!(
            normalize_commit_sha("cd85dc8f1234567890abcdef1234567890abcdef\n"),
            Some("cd85dc8".to_owned())
        );
        for bad in ["", "unknown", "abc", "zzzzzzz", "cd85dc8;rm"] {
            assert_eq!(normalize_commit_sha(bad), None, "expected None for {bad:?}");
        }
    }

    #[test]
    fn update_channel_parse_and_persistence_round_trip() {
        assert_eq!(parse_update_channel("stable").unwrap(), UpdateChannel::Stable);
        assert_eq!(parse_update_channel(" NIGHTLY ").unwrap(), UpdateChannel::Nightly);
        assert!(parse_update_channel("beta").is_err());

        let dir = TempDirGuard::new("cgear-channel-persist").expect("temp dir");
        assert_eq!(load_update_channel(Some(dir.path())), UpdateChannel::Stable);

        save_update_channel(dir.path(), UpdateChannel::Nightly).expect("save nightly");
        assert_eq!(load_update_channel(Some(dir.path())), UpdateChannel::Nightly);

        save_update_channel(dir.path(), UpdateChannel::Stable).expect("save stable");
        assert_eq!(load_update_channel(Some(dir.path())), UpdateChannel::Stable);

        // Corrupt contents gracefully fall back to Stable.
        fs::write(dir.path().join(UPDATE_CHANNEL_FILENAME), "invalid\n").unwrap();
        assert_eq!(load_update_channel(Some(dir.path())), UpdateChannel::Stable);
    }

    #[test]
    fn release_manifest_parses_and_validates_fields() {
        let valid = br#"{
            "channel": "nightly",
            "tag": "nightly",
            "version": "0.1.0",
            "commitSha": "CD85DC8AABB",
            "fullCommitSha": "CD85DC8AABBCCDDEEFF001122334455667788990",
            "publishedAt": "2026-12-30T12:00:00Z"
        }"#;
        let parsed = parse_release_manifest(valid).expect("valid manifest");
        assert_eq!(parsed.channel, UpdateChannel::Nightly);
        assert_eq!(parsed.tag, "nightly");
        assert_eq!(parsed.version, "0.1.0");
        assert_eq!(parsed.commit_sha, "cd85dc8");
        assert_eq!(
            parsed.full_commit_sha.as_deref(),
            Some("cd85dc8aabbccddeeff001122334455667788990")
        );
        assert_eq!(parsed.published_at.as_deref(), Some("2026-12-30T12:00:00Z"));

        // Invalid commit SHA, version, or tag fails closed.
        let bad_sha = br#"{"channel":"nightly","tag":"nightly","version":"0.1.0","commitSha":"unknown"}"#;
        assert!(parse_release_manifest(bad_sha).is_err());

        let bad_ver = br#"{"channel":"nightly","tag":"nightly","version":"dev","commitSha":"cd85dc8"}"#;
        assert!(parse_release_manifest(bad_ver).is_err());

        let bad_tag = br#"{"channel":"nightly","tag":"../evil","version":"0.1.0","commitSha":"cd85dc8"}"#;
        assert!(parse_release_manifest(bad_tag).is_err());
    }

    #[test]
    fn verify_and_validate_release_manifest_enforces_sha256_and_fields() {
        let valid_bytes = br#"{
            "channel": "nightly",
            "tag": "nightly",
            "version": "0.1.0",
            "commitSha": "58798a7"
        }"#;
        let valid_sha = compute_bytes_sha256(valid_bytes);
        let sums = format!(
            "{valid_sha}  cgear-0.1.0-linux-x86_64.tar.gz\n\
             {valid_sha}  release-manifest.json\n"
        );

        let manifest = verify_and_validate_release_manifest(
            valid_bytes,
            &sums,
            UpdateChannel::Nightly,
            "nightly",
            "0.1.0",
        )
        .expect("valid verified manifest");
        assert_eq!(manifest.channel, UpdateChannel::Nightly);
        assert_eq!(manifest.tag, "nightly");
        assert_eq!(manifest.version, "0.1.0");
        assert_eq!(manifest.commit_sha, "58798a7");

        // Missing entry in SHA256SUMS fails closed.
        let missing_sums = format!("{valid_sha}  cgear-0.1.0-linux-x86_64.tar.gz\n");
        let err = verify_and_validate_release_manifest(
            valid_bytes,
            &missing_sums,
            UpdateChannel::Nightly,
            "nightly",
            "0.1.0",
        )
        .expect_err("missing manifest checksum must fail");
        assert!(err.to_string().contains("SHA256SUMS"), "got: {err}");

        // Tampered manifest content fails closed on SHA256 mismatch.
        let tampered_bytes = br#"{
            "channel": "nightly",
            "tag": "nightly",
            "version": "0.1.0",
            "commitSha": "deadbee"
        }"#;
        let err = verify_and_validate_release_manifest(
            tampered_bytes,
            &sums,
            UpdateChannel::Nightly,
            "nightly",
            "0.1.0",
        )
        .expect_err("tampered manifest must fail SHA256 verification");
        assert!(err.to_string().contains("SHA256 mismatch"), "got: {err}");

        // Channel mismatch fails closed even when SHA256 matches.
        let wrong_channel = br#"{
            "channel": "stable",
            "tag": "nightly",
            "version": "0.1.0",
            "commitSha": "58798a7"
        }"#;
        let wrong_channel_sums = format!(
            "{}  release-manifest.json\n",
            compute_bytes_sha256(wrong_channel)
        );
        let err = verify_and_validate_release_manifest(
            wrong_channel,
            &wrong_channel_sums,
            UpdateChannel::Nightly,
            "nightly",
            "0.1.0",
        )
        .expect_err("channel mismatch must fail");
        assert!(err.to_string().contains("channel mismatch"), "got: {err}");

        // Tag mismatch fails closed even when SHA256 matches.
        let wrong_tag = br#"{
            "channel": "nightly",
            "tag": "v0.1.0",
            "version": "0.1.0",
            "commitSha": "58798a7"
        }"#;
        let wrong_tag_sums = format!(
            "{}  release-manifest.json\n",
            compute_bytes_sha256(wrong_tag)
        );
        let err = verify_and_validate_release_manifest(
            wrong_tag,
            &wrong_tag_sums,
            UpdateChannel::Nightly,
            "nightly",
            "0.1.0",
        )
        .expect_err("tag mismatch must fail");
        assert!(err.to_string().contains("tag mismatch"), "got: {err}");

        // Version mismatch vs selected tarball fails closed even when SHA256 matches.
        let err = verify_and_validate_release_manifest(
            valid_bytes,
            &sums,
            UpdateChannel::Nightly,
            "nightly",
            "0.2.0",
        )
        .expect_err("version mismatch must fail");
        assert!(err.to_string().contains("version mismatch"), "got: {err}");
    }

    #[test]
    fn release_download_dir_url_handles_stable_nightly_and_pinned() {
        let (stable_dir, stable_ver, stable_url) =
            release_download_dir_url("https://example.com/releases/", UpdateChannel::Stable, None)
                .unwrap();
        assert_eq!(stable_dir, "https://example.com/releases/latest/download");
        assert_eq!(stable_ver, None);
        assert_eq!(stable_url, "https://example.com/releases/latest");

        let (nightly_dir, nightly_ver, nightly_url) =
            release_download_dir_url("https://example.com/releases", UpdateChannel::Nightly, None)
                .unwrap();
        assert_eq!(nightly_dir, "https://example.com/releases/download/nightly");
        assert_eq!(nightly_ver, None);
        assert_eq!(nightly_url, "https://example.com/releases/tag/nightly");

        let (pinned_dir, pinned_ver, pinned_url) = release_download_dir_url(
            "https://example.com/releases",
            UpdateChannel::Nightly,
            Some("0.2.0"),
        )
        .unwrap();
        assert_eq!(pinned_dir, "https://example.com/releases/download/v0.2.0");
        assert_eq!(pinned_ver.as_deref(), Some("0.2.0"));
        assert_eq!(pinned_url, "https://example.com/releases/tag/v0.2.0");
    }

    #[test]
    fn update_available_compares_semver_for_stable_and_sha_for_nightly() {
        assert!(is_update_available_for_channel(
            UpdateChannel::Stable,
            "0.1.0",
            Some("aaaaaaa"),
            "0.2.0",
            Some("aaaaaaa"),
        ));
        assert!(!is_update_available_for_channel(
            UpdateChannel::Stable,
            "0.1.0",
            Some("aaaaaaa"),
            "0.1.0",
            Some("bbbbbbb"),
        ));
        assert!(is_update_available_for_channel(
            UpdateChannel::Nightly,
            "0.1.0",
            Some("aaaaaaa"),
            "0.1.0",
            Some("bbbbbbb"),
        ));
        assert!(is_update_available_for_channel(
            UpdateChannel::Nightly,
            "0.1.0",
            None,
            "0.1.0",
            Some("bbbbbbb"),
        ));
        assert!(!is_update_available_for_channel(
            UpdateChannel::Nightly,
            "0.1.0",
            Some("aaaaaaa"),
            "0.1.0",
            Some("aaaaaaa"),
        ));
        assert!(!is_update_available_for_channel(
            UpdateChannel::Nightly,
            "0.1.0",
            Some("aaaaaaa"),
            "0.1.0",
            None,
        ));
    }
}
