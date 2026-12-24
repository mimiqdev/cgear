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
/// Dropping the guard removes `cgear.lock` (only if it still refers to the
/// locked inode) and releases the OS lock.
pub struct ServerLock {
    path: PathBuf,
    file: File,
    info: ServerLockInfo,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
}

impl ServerLock {
    /// Acquires an exclusive non-blocking lock on `<data_dir>/cgear.lock` and
    /// writes the current process metadata as JSON.
    pub fn acquire(data_dir: &Path, host: &str, port: u16) -> Result<Self> {
        std::fs::create_dir_all(data_dir)
            .with_context(|| format!("failed to create data dir {}", data_dir.display()))?;
        let path = data_dir.join(LOCK_FILE_NAME);
        let info = ServerLockInfo {
            pid: std::process::id(),
            host: host.to_owned(),
            port,
            started_at: IsoDateTime::now().as_str().to_owned(),
        };

        #[cfg(unix)]
        let (mut file, dev, ino) = acquire_unix_lock(&path, data_dir)?;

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

        Ok(Self {
            path,
            file,
            info,
            #[cfg(unix)]
            dev,
            #[cfg(unix)]
            ino,
        })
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

impl Drop for ServerLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            if let Ok(meta) = std::fs::symlink_metadata(&self.path)
                && meta.dev() == self.dev
                && meta.ino() == self.ino
            {
                let _ = std::fs::remove_file(&self.path);
            }
        }
        #[cfg(not(unix))]
        {
            let _ = std::fs::remove_file(&self.path);
        }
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
fn acquire_unix_lock(path: &Path, data_dir: &Path) -> Result<(File, u64, u64)> {
    use std::os::unix::fs::{MetadataExt as _, OpenOptionsExt as _};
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

        let fd_meta = file.metadata()?;
        if let Ok(path_meta) = std::fs::symlink_metadata(path)
            && path_meta.dev() == fd_meta.dev()
            && path_meta.ino() == fd_meta.ino()
        {
            return Ok((file, fd_meta.dev(), fd_meta.ino()));
        }
        // Previous lock holder unlinked the file between open() and flock(); retry on the new path.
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
    fn acquire_writes_json_updates_endpoint_and_cleans_up_on_drop() {
        let dir = TempDir::new("basic");
        let lock_path = dir.0.join(LOCK_FILE_NAME);

        {
            let mut lock = ServerLock::acquire(&dir.0, "127.0.0.1", 0).expect("acquire lock");
            assert!(lock_path.is_file());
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

        assert!(!lock_path.exists(), "lockfile should be removed on drop");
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

        let lock = ServerLock::acquire(&dir.0, "127.0.0.1", 7321).expect("reclaim stale lock");
        let parsed: ServerLockInfo =
            serde_json::from_str(&std::fs::read_to_string(&lock_path).expect("read lock"))
                .expect("parse lock json");
        assert_eq!(parsed.pid, std::process::id());
        assert_eq!(parsed.port, 7321);
        drop(lock);
        assert!(!lock_path.exists());
    }
}
