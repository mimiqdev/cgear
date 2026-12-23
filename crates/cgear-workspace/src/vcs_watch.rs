//! Checkout-specific hints. Polling remains authoritative for worktree contents.
use crate::vcs::run_git_stdout;
use rustix::fs::inotify::{self, CreateFlags, ReadFlags as Event, WatchFlags as Watch};
use std::{io, mem::MaybeUninit, os::fd::OwnedFd, path::Path};
use tokio::io::unix::AsyncFd;

pub struct HeadWatch {
    fd: AsyncFd<OwnedFd>,
    checkout: i32,
}

impl HeadWatch {
    pub async fn open(root: &Path) -> Option<Self> {
        let root = root.to_owned();
        let dirs = tokio::task::spawn_blocking(move || {
            run_git_stdout(
                &root,
                &[
                    "rev-parse",
                    "--path-format=absolute",
                    "--git-dir",
                    "--git-common-dir",
                ],
            )
        })
        .await
        .ok()?
        .ok()?;
        let mut paths = dirs.lines().map(Path::new);
        let git = paths.next()?;
        let common = paths.next()?;
        if paths.next().is_some() || !git.is_absolute() || !common.is_absolute() {
            return None;
        }
        // Watch the directory, since Git atomically renames HEAD.lock over HEAD.
        let fd = inotify::init(CreateFlags::CLOEXEC | CreateFlags::NONBLOCK).ok()?;
        let mask = Watch::ONLYDIR
            | Watch::MOVE_SELF
            | Watch::DELETE_SELF
            | Watch::MOVE
            | Watch::DELETE
            | Watch::CLOSE_WRITE;
        let checkout = inotify::add_watch(&fd, git, mask).ok()?;
        for dir in [git, common] {
            let table = dir.join("reftable");
            if table.is_dir() {
                inotify::add_watch(&fd, table, mask).ok()?;
            }
            if git == common {
                break;
            }
        }
        Some(Self {
            // SAFETY: AsyncFd owns this fresh OwnedFd exclusively. Reads only borrow it.
            fd: unsafe { AsyncFd::register(fd) }.ok()?,
            checkout,
        })
    }

    pub async fn changed(&self) -> io::Result<()> {
        loop {
            let mut ready = self.fd.readable().await?;
            let result = ready.try_io(|fd| -> io::Result<bool> {
                let mut buffer = [MaybeUninit::uninit(); 8192];
                let mut reader = inotify::Reader::new(fd.get_ref(), &mut buffer);
                let mut refresh = false;
                loop {
                    let e = reader.next()?;
                    let mask = e.events();
                    if mask.intersects(
                        Event::IGNORED
                            | Event::MOVE_SELF
                            | Event::DELETE_SELF
                            | Event::QUEUE_OVERFLOW,
                    ) {
                        return Err(io::Error::other("reopen Git metadata watch"));
                    }
                    let name = e.file_name().map(|n| n.to_bytes()).unwrap_or_default();
                    refresh |= if e.wd() == self.checkout {
                        matches!(name, b"HEAD" | b"index")
                            || (name == b"HEAD.lock"
                                && mask.intersects(Event::DELETE | Event::MOVED_FROM))
                    } else {
                        name == b"tables.list"
                    };
                    if reader.is_buffer_empty() {
                        return Ok(refresh);
                    }
                }
            });
            if let Ok(changed) = result {
                if changed? {
                    return Ok(());
                }
                tokio::task::yield_now().await;
            }
        }
    }
}
