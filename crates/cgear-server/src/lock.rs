//! Advisory process lockfile (`cgear.lock`) preventing duplicate `cgear serve`
//! instances from sharing the same `data_dir`.

use std::fs::{File, OpenOptions};
use std::io::{Read as _, Seek as _, SeekFrom, Write as _};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, bail};
use cgear_contracts::IsoDateTime;
use serde::{Deserialize, Serialize};

pub const LOCK_FILE_NAME: &str = "cgear.lock";
const MAX_LOCK_READ_BYTES: u64 = 4096;
#[cfg(unix)]
const MAX_ACQUIRE_ATTEMPTS: usize = 5;

/// Metadata written into `<data_dir>/cgear.lock` while `cgear serve` holds the lock.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerLockInfo {
    pub pid: u32,
    pub host: String,
    pub port: u16,
    pub started_at: String,
}

/// Exclusive advisory lock held for the lifetime of a `cgear serve` process.
///
/// On Unix, `cgear.lock` is kept as a persistent lockfile and dropping the guard
/// lets the kernel release `flock` automatically on file descriptor close,
/// avoiding unlink-vs-acquire TOCTOU races.
pub struct ServerLock {
    path: PathBuf,
    file: File,
    info: ServerLockInfo,
}

impl ServerLock {
    /// Acquires an exclusive non-blocking lock on `<data_dir>/cgear.lock` and
    /// writes the current process metadata as JSON.
    pub fn acquire(data_dir: &Path, host: &str, port: u16) -> Result<Self> {
        cgear_core::persistence::ensure_private_dir(data_dir)
            .with_context(|| format!("failed to create data dir {}", data_dir.display()))?;
        let path = data_dir.join(LOCK_FILE_NAME);
        let info = ServerLockInfo {
            pid: std::process::id(),
            host: host.to_owned(),
            port,
            started_at: IsoDateTime::now().as_str().to_owned(),
        };

        #[cfg(unix)]
        let mut file = acquire_unix_lock(&path, data_dir)?;

        #[cfg(not(unix))]
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)
            .map_err(|err| {
                if err.kind() == std::io::ErrorKind::AlreadyExists {
                    anyhow!(
                        "another cgear server lock already exists at {}",
                        path.display()
                    )
                } else {
                    anyhow!(err).context(format!("failed to create lockfile {}", path.display()))
                }
            })?;

        write_lock_info(&mut file, &info)
            .with_context(|| format!("failed to write lockfile {}", path.display()))?;

        Ok(Self { path, file, info })
    }

    /// Updates the recorded listen host and port (for example after binding port `0`).
    pub fn update_endpoint(&mut self, host: &str, port: u16) -> Result<()> {
        self.info.host = host.to_owned();
        self.info.port = port;
        write_lock_info(&mut self.file, &self.info)
            .with_context(|| format!("failed to update lockfile {}", self.path.display()))
    }

    pub fn info(&self) -> &ServerLockInfo {
        &self.info
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Reads `<data_dir>/cgear.lock` when a live `cgear serve` process currently holds
/// the exclusive lock. Returns `None` if missing, stale (unlocked), or unreadable.
pub fn read_active_lock_info(data_dir: &Path) -> Option<ServerLockInfo> {
    let path = data_dir.join(LOCK_FILE_NAME);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        use std::os::unix::io::AsRawFd as _;

        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&path)
            .ok()?;
        let meta = file.metadata().ok()?;
        if !meta.file_type().is_file() {
            return None;
        }
        // A live server holds LOCK_EX; LOCK_SH | LOCK_NB fails with EWOULDBLOCK/EAGAIN only then.
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_SH | libc::LOCK_NB) };
        if rc == 0 {
            return None;
        }
        let raw = std::io::Error::last_os_error().raw_os_error();
        if raw != Some(libc::EWOULDBLOCK) && raw != Some(libc::EAGAIN) {
            return None;
        }
        let mut raw = String::new();
        file.take(MAX_LOCK_READ_BYTES).read_to_string(&mut raw).ok()?;
        serde_json::from_str::<ServerLockInfo>(&raw).ok()
    }
    #[cfg(not(unix))]
    {
        let file = OpenOptions::new().read(true).open(&path).ok()?;
        let mut raw = String::new();
        file.take(MAX_LOCK_READ_BYTES).read_to_string(&mut raw).ok()?;
        serde_json::from_str::<ServerLockInfo>(&raw).ok()
    }
}

#[cfg(not(unix))]
impl Drop for ServerLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn write_lock_info(file: &mut File, info: &ServerLockInfo) -> Result<()> {
    let encoded = serde_json::to_vec_pretty(info)?;
    file.set_len(0)?;
    file.seek(SeekFrom::Start(0))?;
    file.write_all(&encoded)?;
    file.write_all(b"\n")?;
    file.sync_all()?;
    Ok(())
}

fn format_contended_message(data_dir: &Path, file: &mut File) -> String {
    let mut raw = String::new();
    if file.seek(SeekFrom::Start(0)).is_ok() {
        let _ = file.take(MAX_LOCK_READ_BYTES).read_to_string(&mut raw);
    }
    if let Ok(existing) = serde_json::from_str::<ServerLockInfo>(&raw) {
        format!(
            "another cgear server is already running for {} (pid {}, {}:{}, started {})",
            data_dir.display(),
            existing.pid,
            existing.host,
            existing.port,
            existing.started_at
        )
    } else {
        format!(
            "another cgear server is already running for {}",
            data_dir.display()
        )
    }
}

#[cfg(unix)]
fn acquire_unix_lock(path: &Path, data_dir: &Path) -> Result<File> {
    use std::os::unix::fs::{MetadataExt as _, OpenOptionsExt as _, PermissionsExt as _};
    use std::os::unix::io::AsRawFd as _;

    for _ in 0..MAX_ACQUIRE_ATTEMPTS {
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .with_context(|| format!("failed to open lockfile {}", path.display()))?;

        let fd_meta = file
            .metadata()
            .with_context(|| format!("failed to stat lockfile {}", path.display()))?;
        if !fd_meta.file_type().is_file() {
            bail!("lockfile {} is not a regular file", path.display());
        }
        if fd_meta.nlink() != 1 {
            bail!(
                "lockfile {} has unexpected link count {} (expected 1)",
                path.display(),
                fd_meta.nlink()
            );
        }
        let euid = unsafe { libc::geteuid() };
        if fd_meta.uid() != euid {
            bail!(
                "lockfile {} is owned by uid {} (expected {})",
                path.display(),
                fd_meta.uid(),
                euid
            );
        }

        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc != 0 {
            let err = std::io::Error::last_os_error();
            let raw = err.raw_os_error();
            if raw == Some(libc::EWOULDBLOCK) || raw == Some(libc::EAGAIN) {
                bail!("{}", format_contended_message(data_dir, &mut file));
            }
            return Err(anyhow!(err)).with_context(|| {
                format!("failed to acquire lock on {}", path.display())
            });
        }

        if let Ok(path_meta) = std::fs::symlink_metadata(path)
            && path_meta.dev() == fd_meta.dev()
            && path_meta.ino() == fd_meta.ino()
        {
            if fd_meta.permissions().mode() & 0o777 != 0o600 {
                file.set_permissions(std::fs::Permissions::from_mode(0o600))
                    .with_context(|| {
                        format!("failed to set 0o600 permissions on lockfile {}", path.display())
                    })?;
            }
            return Ok(file);
        }
        // Path changed between open() and flock(); retry against the current path entry.
    }

    bail!(
        "failed to acquire lockfile {} after {MAX_ACQUIRE_ATTEMPTS} attempts",
        path.display()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!("cgear-lock-{label}-{}", Uuid::new_v4()));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn acquire_writes_json_updates_endpoint_and_releases_flock_on_drop() {
        let dir = TempDir::new("basic");
        let lock_path = dir.0.join(LOCK_FILE_NAME);

        {
            let mut lock = ServerLock::acquire(&dir.0, "127.0.0.1", 0).expect("acquire lock");
            assert!(lock_path.is_file());
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                assert_eq!(
                    std::fs::symlink_metadata(&dir.0).expect("stat dir").permissions().mode() & 0o777,
                    0o700
                );
                assert_eq!(
                    std::fs::symlink_metadata(&lock_path).expect("stat lock").permissions().mode()
                        & 0o777,
                    0o600
                );
            }
            let parsed: ServerLockInfo =
                serde_json::from_str(&std::fs::read_to_string(&lock_path).expect("read lock"))
                    .expect("parse lock json");
            assert_eq!(parsed.pid, std::process::id());
            assert_eq!(parsed.host, "127.0.0.1");
            assert_eq!(parsed.port, 0);
            assert!(!parsed.started_at.is_empty());

            lock.update_endpoint("127.0.0.1", 7319).expect("update endpoint");
            let updated: ServerLockInfo =
                serde_json::from_str(&std::fs::read_to_string(&lock_path).expect("read lock"))
                    .expect("parse updated lock json");
            assert_eq!(updated.port, 7319);
        }

        #[cfg(unix)]
        assert!(lock_path.is_file(), "persistent lockfile should remain on unix");
        let reacquired = ServerLock::acquire(&dir.0, "127.0.0.1", 7322)
            .expect("subsequent acquire must succeed immediately after drop");
        assert_eq!(reacquired.info().port, 7322);
    }

    #[test]
    fn duplicate_acquire_against_same_data_dir_fails_with_holder_details() {
        let dir = TempDir::new("contention");
        let _first = ServerLock::acquire(&dir.0, "127.0.0.1", 7319).expect("first lock");

        let err = match ServerLock::acquire(&dir.0, "127.0.0.1", 7320) {
            Ok(_) => panic!("second lock must fail"),
            Err(err) => err,
        };
        let msg = err.to_string();
        assert!(msg.contains("already running"), "unexpected message: {msg}");
        assert!(msg.contains(&std::process::id().to_string()), "missing pid: {msg}");
        assert!(msg.contains("127.0.0.1:7319"), "missing endpoint: {msg}");
    }

    #[test]
    fn stale_lockfile_without_live_flock_is_reclaimed() {
        let dir = TempDir::new("stale");
        let lock_path = dir.0.join(LOCK_FILE_NAME);
        std::fs::write(
            &lock_path,
            r#"{"pid":999999,"host":"127.0.0.1","port":7319,"startedAt":"2020-01-01T00:00:00.000Z"}"#,
        )
        .expect("write stale lock");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&lock_path, std::fs::Permissions::from_mode(0o644))
                .expect("chmod permissive stale lock");
        }

        let lock = ServerLock::acquire(&dir.0, "127.0.0.1", 7321).expect("reclaim stale lock");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(
                std::fs::symlink_metadata(&lock_path).expect("stat lock").permissions().mode()
                    & 0o777,
                0o600
            );
        }
        let parsed: ServerLockInfo =
            serde_json::from_str(&std::fs::read_to_string(&lock_path).expect("read lock"))
                .expect("parse lock json");
        assert_eq!(parsed.pid, std::process::id());
        assert_eq!(parsed.port, 7321);
        drop(lock);

        let reacquired = ServerLock::acquire(&dir.0, "127.0.0.1", 7323)
            .expect("reacquire after drop");
        assert_eq!(reacquired.info().port, 7323);
    }

    #[cfg(unix)]
    #[test]
    fn acquire_rejects_symlink_and_hardlink_lockfiles() {
        let dir = TempDir::new("links");
        let target = dir.0.join("target");
        std::fs::write(&target, b"not-a-lock").expect("write target");
        let lock_path = dir.0.join(LOCK_FILE_NAME);

        std::os::unix::fs::symlink(&target, &lock_path).expect("create symlink");
        let symlink_err = match ServerLock::acquire(&dir.0, "127.0.0.1", 7319) {
            Ok(_) => panic!("symlink lockfile must be rejected"),
            Err(err) => err,
        };
        assert!(symlink_err.to_string().contains("failed to open lockfile"));
        std::fs::remove_file(&lock_path).expect("remove symlink");

        std::fs::hard_link(&target, &lock_path).expect("create hardlink");
        let hardlink_err = match ServerLock::acquire(&dir.0, "127.0.0.1", 7319) {
            Ok(_) => panic!("hardlink lockfile must be rejected"),
            Err(err) => err,
        };
        assert!(hardlink_err.to_string().contains("unexpected link count"));
    }
}
