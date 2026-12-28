use anyhow::Result;
use async_trait::async_trait;
use cgear_contracts::{CheckpointRollbackSafety, RunId, ThreadId};

/// Decoupled checkpoint hook implemented by `cgear-workspace` and injected into
/// `cgear-core` so turn-end capture and rollback stay independent of Git details.
#[async_trait]
pub trait CheckpointEngine: Send + Sync {
    /// Idempotently captures the pre-thread baseline working tree before the thread's first turn.
    async fn capture_baseline(
        &self,
        _root_path: &str,
        _thread_id: &ThreadId,
    ) -> Result<Option<(String, String)>> {
        Ok(None)
    }

    /// Captures the workspace state at the end of `run_id` and returns `(git_ref, tree_sha)`.
    async fn capture(
        &self,
        root_path: &str,
        thread_id: &ThreadId,
        run_id: &RunId,
    ) -> Result<(String, String)>;

    /// Verifies whether rolling back `root_path` to `git_ref` is safe.
    async fn check_rollback_safety(
        &self,
        root_path: &str,
        git_ref: &str,
    ) -> Result<CheckpointRollbackSafety>;

    /// Restores `root_path` to the tree referenced by `git_ref`.
    async fn rollback(&self, root_path: &str, git_ref: &str) -> Result<()>;

    /// Whether each workspace-relative path exists in checkpoint `git_ref` and each
    /// commit exists in the workspace's repositories, in request order.
    async fn inspect_evidence(
        &self,
        _root_path: &str,
        _git_ref: &str,
        _paths: &[String],
        _commits: &[String],
    ) -> Result<(Vec<bool>, Vec<bool>)> {
        anyhow::bail!("this checkpoint engine cannot inspect evidence")
    }
}

/// Launches pending setup once. Concurrent calls wait for the same preparation.
#[async_trait]
pub trait WorktreeSetup: Send + Sync {
    async fn prepare(&self, owner: &ThreadId) -> Result<()>;
}
