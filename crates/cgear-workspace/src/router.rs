//! Multi-backend workspace router dispatching by requested or bound `WorkspaceBackendKind`.
//!
//! Guarantees fail-closed behavior: requests targeting an unregistered backend (for example
//! `WorkspaceBackendKind::Layerfs` when LayerFS is unavailable) return
//! `WorkspaceBackendError::Unavailable` and never silently fall back to `GitWorktree`
//! or the host checkout.

use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use cgear_contracts::{
    LayerfsCompactResult, LayerfsFileHistoryPage, ThreadId, WorkspaceBackend,
    WorkspaceBackendError, WorkspaceBackendKind, WorkspaceBinding, WorktreePullRequest,
};

#[derive(Clone)]
pub struct WorkspaceBackendRouter {
    git_worktree: Arc<dyn WorkspaceBackend>,
    layerfs: Option<Arc<dyn WorkspaceBackend>>,
    default_backend: WorkspaceBackendKind,
}

impl WorkspaceBackendRouter {
    pub fn new(git_worktree: Arc<dyn WorkspaceBackend>) -> Self {
        Self {
            git_worktree,
            layerfs: None,
            default_backend: WorkspaceBackendKind::GitWorktree,
        }
    }

    pub fn with_layerfs(mut self, backend: Option<Arc<dyn WorkspaceBackend>>) -> Self {
        self.layerfs = backend;
        self
    }

    pub fn with_default_backend(mut self, kind: WorkspaceBackendKind) -> Self {
        self.default_backend = kind;
        self
    }

    pub fn default_backend(&self) -> WorkspaceBackendKind {
        self.default_backend
    }

    pub fn has_backend(&self, kind: WorkspaceBackendKind) -> bool {
        match kind {
            WorkspaceBackendKind::GitWorktree => true,
            WorkspaceBackendKind::Layerfs => self.layerfs.is_some(),
        }
    }

    pub fn for_kind(
        &self,
        kind: WorkspaceBackendKind,
    ) -> Result<Arc<dyn WorkspaceBackend>, WorkspaceBackendError> {
        match kind {
            WorkspaceBackendKind::GitWorktree => Ok(Arc::clone(&self.git_worktree)),
            WorkspaceBackendKind::Layerfs => self.layerfs.clone().ok_or_else(|| {
                WorkspaceBackendError::Unavailable {
                    backend: WorkspaceBackendKind::Layerfs,
                    reason: "LayerFS backend is not registered or available on this host".to_owned(),
                }
            }),
        }
    }
}

#[async_trait]
impl WorkspaceBackend for WorkspaceBackendRouter {
    fn kind(&self) -> WorkspaceBackendKind {
        self.default_backend
    }

    fn has_backend(&self, kind: WorkspaceBackendKind) -> bool {
        WorkspaceBackendRouter::has_backend(self, kind)
    }

    fn ensure_ready(&self, binding: &WorkspaceBinding) -> Result<(), WorkspaceBackendError> {
        self.for_kind(binding.backend)?.ensure_ready(binding)
    }

    fn validate_managed_workspace(
        &self,
        project_root: &Path,
        thread_id: &ThreadId,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        self.for_kind(binding.backend)?
            .validate_managed_workspace(project_root, thread_id, binding)
    }

    async fn fetch_pull_request_base(
        &self,
        repo_root: &str,
        selection: &WorktreePullRequest,
    ) -> Result<String, WorkspaceBackendError> {
        self.fetch_pull_request_base_for(self.default_backend, repo_root, selection)
            .await
    }

    async fn fetch_pull_request_base_for(
        &self,
        backend: WorkspaceBackendKind,
        repo_root: &str,
        selection: &WorktreePullRequest,
    ) -> Result<String, WorkspaceBackendError> {
        self.for_kind(backend)?
            .fetch_pull_request_base(repo_root, selection)
            .await
    }

    fn finish_pull_request_checkout(
        &self,
        binding: &WorkspaceBinding,
        selection: &WorktreePullRequest,
    ) -> Result<(), WorkspaceBackendError> {
        self.for_kind(binding.backend)?
            .finish_pull_request_checkout(binding, selection)
    }

    async fn checkout_existing_branch(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        branch: &str,
        expected_sha: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.checkout_existing_branch_for(
            self.default_backend,
            repo_root,
            thread_id,
            branch,
            expected_sha,
        )
        .await
    }

    async fn checkout_existing_branch_for(
        &self,
        backend: WorkspaceBackendKind,
        repo_root: &str,
        thread_id: &ThreadId,
        branch: &str,
        expected_sha: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.for_kind(backend)?
            .checkout_existing_branch(repo_root, thread_id, branch, expected_sha)
            .await
    }

    async fn prewarm_project_for(
        &self,
        backend: WorkspaceBackendKind,
        repo_root: &str,
    ) -> Result<(), WorkspaceBackendError> {
        self.for_kind(backend)?.prewarm_project(repo_root).await
    }

    async fn prepare_worktree(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.prepare_worktree_for(
            self.default_backend,
            repo_root,
            thread_id,
            base_ref,
            new_branch,
        )
        .await
    }

    async fn prepare_worktree_for(
        &self,
        backend: WorkspaceBackendKind,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.for_kind(backend)?
            .prepare_worktree(repo_root, thread_id, base_ref, new_branch)
            .await
    }

    async fn prepare_task_folder(
        &self,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
        repositories: &[String],
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.prepare_task_folder_for(
            self.default_backend,
            repo_root,
            thread_id,
            base_ref,
            new_branch,
            repositories,
        )
        .await
    }

    async fn prepare_task_folder_for(
        &self,
        backend: WorkspaceBackendKind,
        repo_root: &str,
        thread_id: &ThreadId,
        base_ref: Option<&str>,
        new_branch: Option<&str>,
        repositories: &[String],
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.for_kind(backend)?
            .prepare_task_folder(repo_root, thread_id, base_ref, new_branch, repositories)
            .await
    }

    async fn remove_worktree(
        &self,
        binding: &WorkspaceBinding,
    ) -> Result<(), WorkspaceBackendError> {
        self.for_kind(binding.backend)?
            .remove_worktree(binding)
            .await
    }

    async fn commit_workspace_state(
        &self,
        binding: &WorkspaceBinding,
        message: &str,
        caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        self.for_kind(binding.backend)?
            .commit_workspace_state(binding, message, caller)
            .await
    }

    async fn candidate_diff_stats(
        &self,
        binding: &WorkspaceBinding,
        base: &str,
        commit: &str,
        caller: &str,
    ) -> Result<cgear_contracts::CandidateDiffStats, WorkspaceBackendError> {
        self.for_kind(binding.backend)?
            .candidate_diff_stats(binding, base, commit, caller)
            .await
    }

    async fn restore_workspace_snapshot(
        &self,
        binding: &WorkspaceBinding,
        thread_id: &ThreadId,
        commit: &str,
        caller: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.for_kind(binding.backend)?
            .restore_workspace_snapshot(binding, thread_id, commit, caller)
            .await
    }

    async fn retire_workspace_branch(
        &self,
        binding: &WorkspaceBinding,
        caller: &str,
    ) -> Result<(), WorkspaceBackendError> {
        self.for_kind(binding.backend)?.retire_workspace_branch(binding, caller).await
    }

    async fn remount_workspace(
        &self,
        binding: &WorkspaceBinding,
        caller: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.for_kind(binding.backend)?
            .remount_workspace(binding, caller)
            .await
    }

    async fn refresh_project_base(
        &self,
        repo_root: &str,
        caller: &str,
    ) -> Result<String, WorkspaceBackendError> {
        self.for_kind(WorkspaceBackendKind::Layerfs)?
            .refresh_project_base(repo_root, caller)
            .await
    }

    async fn prepare_child_from_parent(
        &self,
        parent_binding: &WorkspaceBinding,
        child_thread_id: &ThreadId,
        at_commit: Option<&str>,
        caller: &str,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.prepare_child_from_parent_for(
            self.default_backend,
            parent_binding,
            child_thread_id,
            at_commit,
            caller,
            new_branch,
        )
        .await
    }

    async fn prepare_child_from_parent_for(
        &self,
        backend: WorkspaceBackendKind,
        parent_binding: &WorkspaceBinding,
        child_thread_id: &ThreadId,
        at_commit: Option<&str>,
        caller: &str,
        new_branch: Option<&str>,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.for_kind(backend)?
            .prepare_child_from_parent(
                parent_binding,
                child_thread_id,
                at_commit,
                caller,
                new_branch,
            )
            .await
    }

    async fn file_history_provenance(
        &self,
        binding: &WorkspaceBinding,
        rel_path: &str,
        caller: &str,
    ) -> Result<LayerfsFileHistoryPage, WorkspaceBackendError> {
        self.for_kind(binding.backend)?
            .file_history_provenance(binding, rel_path, caller)
            .await
    }

    async fn get_project_base_status(
        &self,
        repo_root: &str,
        caller: &str,
    ) -> Result<Option<String>, WorkspaceBackendError> {
        self.for_kind(WorkspaceBackendKind::Layerfs)?
            .get_project_base_status(repo_root, caller)
            .await
    }

    async fn compact_store(
        &self,
        caller: &str,
    ) -> Result<LayerfsCompactResult, WorkspaceBackendError> {
        self.for_kind(WorkspaceBackendKind::Layerfs)?
            .compact_store(caller)
            .await
    }

    async fn unmount_workspace(
        &self,
        binding: &WorkspaceBinding,
        caller: &str,
    ) -> Result<(), WorkspaceBackendError> {
        self.for_kind(binding.backend)?
            .unmount_workspace(binding, caller)
            .await
    }

    async fn inspect_workspace(
        &self,
        path: &str,
    ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
        self.git_worktree.inspect_workspace(path).await
    }

    fn worktree_path_exists(&self, thread_id: &ThreadId) -> Option<bool> {
        self.worktree_path_exists_for(self.default_backend, thread_id)
    }

    fn worktree_path_exists_for(
        &self,
        backend: WorkspaceBackendKind,
        thread_id: &ThreadId,
    ) -> Option<bool> {
        self.for_kind(backend)
            .ok()?
            .worktree_path_exists(thread_id)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use cgear_contracts::{LayerfsBindingMeta, WorkspaceMode};

    use super::*;

    #[derive(Clone)]
    struct StubBackend {
        kind: WorkspaceBackendKind,
        calls: Arc<Mutex<Vec<String>>>,
        fail_ensure_ready: bool,
    }

    impl StubBackend {
        fn new(kind: WorkspaceBackendKind) -> Self {
            Self {
                kind,
                calls: Arc::new(Mutex::new(Vec::new())),
                fail_ensure_ready: false,
            }
        }

        fn recorded(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl WorkspaceBackend for StubBackend {
        fn kind(&self) -> WorkspaceBackendKind {
            self.kind
        }

        fn ensure_ready(&self, binding: &WorkspaceBinding) -> Result<(), WorkspaceBackendError> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("{:?}:ensure_ready", self.kind));
            if self.fail_ensure_ready {
                return Err(WorkspaceBackendError::MountUnavailable {
                    path: binding.root_path.clone(),
                    reason: "unmounted".to_owned(),
                    remediation: Some("remount workspace".to_owned()),
                });
            }
            Ok(())
        }

        fn validate_managed_workspace(
            &self,
            _project_root: &Path,
            thread_id: &ThreadId,
            _binding: &WorkspaceBinding,
        ) -> Result<(), WorkspaceBackendError> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("{:?}:validate:{thread_id}", self.kind));
            Ok(())
        }

        async fn prepare_worktree(
            &self,
            _repo_root: &str,
            thread_id: &ThreadId,
            _base_ref: Option<&str>,
            _new_branch: Option<&str>,
        ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("{:?}:prepare:{thread_id}", self.kind));
            Ok(WorkspaceBinding {
                mode: WorkspaceMode::Worktree,
                backend: self.kind,
                root_path: format!("/tmp/{:?}/{thread_id}", self.kind),
                branch: Some("main".to_owned()),
                base_commit: None,
                repositories: Vec::new(),
                layerfs: (self.kind == WorkspaceBackendKind::Layerfs).then(|| {
                    LayerfsBindingMeta {
                        store: "cgear".to_owned(),
                        store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
                        project: "cgear/p1".to_owned(),
                        branch: format!("thread-{thread_id}"),
                        parent_branch: None,
                        workspace_handle: format!("host:thread-{thread_id}"),
                        workspace_id: None,
                        caller: None,
                        base_layerfs_commit: None,
                        last_commit_id: None,
                    }
                }),
            })
        }

        async fn remove_worktree(
            &self,
            binding: &WorkspaceBinding,
        ) -> Result<(), WorkspaceBackendError> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("{:?}:remove:{}", self.kind, binding.root_path));
            Ok(())
        }

        async fn inspect_workspace(
            &self,
            path: &str,
        ) -> Result<WorkspaceBinding, WorkspaceBackendError> {
            Ok(WorkspaceBinding {
                mode: WorkspaceMode::Worktree,
                backend: self.kind,
                root_path: path.to_owned(),
                branch: None,
                base_commit: None,
                repositories: Vec::new(),
                layerfs: None,
            })
        }
    }

    #[tokio::test]
    async fn fails_closed_when_layerfs_is_not_registered() {
        let git = Arc::new(StubBackend::new(WorkspaceBackendKind::GitWorktree));
        let router = WorkspaceBackendRouter::new(git.clone());
        let tid = ThreadId::new("t1");

        assert!(router.has_backend(WorkspaceBackendKind::GitWorktree));
        assert!(!router.has_backend(WorkspaceBackendKind::Layerfs));

        let err = router
            .prepare_worktree_for(WorkspaceBackendKind::Layerfs, "/repo", &tid, None, None)
            .await
            .expect_err("must not fall back to git-worktree");
        assert!(matches!(
            err,
            WorkspaceBackendError::Unavailable {
                backend: WorkspaceBackendKind::Layerfs,
                ..
            }
        ));
        assert_eq!(err.code(), "workspace_backend_unavailable");
        assert!(git.recorded().is_empty(), "git backend must never be called");

        let layerfs_binding = WorkspaceBinding {
            mode: WorkspaceMode::Worktree,
            backend: WorkspaceBackendKind::Layerfs,
            root_path: "/mnt/layerfs/t1".to_owned(),
            branch: Some("thread-t1".to_owned()),
            base_commit: None,
            repositories: Vec::new(),
            layerfs: Some(LayerfsBindingMeta {
                store: "cgear".to_owned(),
                store_kind: Some(cgear_contracts::LayerfsStoreKind::Sqlite),
                project: "cgear/p1".to_owned(),
                branch: "thread-t1".to_owned(),
                parent_branch: None,
                workspace_handle: "host:thread-t1".to_owned(),
                workspace_id: None,
                caller: None,
                base_layerfs_commit: None,
                last_commit_id: None,
            }),
        };
        assert_eq!(
            router.ensure_ready(&layerfs_binding).unwrap_err().code(),
            "workspace_backend_unavailable"
        );
        assert_eq!(
            router
                .validate_managed_workspace(Path::new("/repo"), &tid, &layerfs_binding)
                .unwrap_err()
                .code(),
            "workspace_backend_unavailable"
        );
        assert_eq!(
            router.remove_worktree(&layerfs_binding).await.unwrap_err().code(),
            "workspace_backend_unavailable"
        );
        assert_eq!(
            router
                .commit_workspace_state(&layerfs_binding, "turn", "thread:t1")
                .await
                .unwrap_err()
                .code(),
            "workspace_backend_unavailable"
        );
        assert_eq!(
            router
                .remount_workspace(&layerfs_binding, "thread:t1")
                .await
                .unwrap_err()
                .code(),
            "workspace_backend_unavailable"
        );
        assert_eq!(
            router
                .refresh_project_base("/repo", "system:cgear")
                .await
                .unwrap_err()
                .code(),
            "workspace_backend_unavailable"
        );
        assert_eq!(
            router
                .prepare_child_from_parent_for(
                    WorkspaceBackendKind::Layerfs,
                    &layerfs_binding,
                    &ThreadId::new("child1"),
                    Some("c0"),
                    "topic:top1:worker:child1",
                    None,
                )
                .await
                .unwrap_err()
                .code(),
            "workspace_backend_unavailable"
        );
        assert_eq!(
            router
                .file_history_provenance(&layerfs_binding, "src/lib.rs", "thread:t1")
                .await
                .unwrap_err()
                .code(),
            "workspace_backend_unavailable"
        );
        assert_eq!(
            router
                .get_project_base_status("/repo", "system:cgear")
                .await
                .unwrap_err()
                .code(),
            "workspace_backend_unavailable"
        );
        assert_eq!(
            router
                .compact_store("system:cgear")
                .await
                .unwrap_err()
                .code(),
            "workspace_backend_unavailable"
        );
        assert_eq!(
            router
                .unmount_workspace(&layerfs_binding, "thread:t1")
                .await
                .unwrap_err()
                .code(),
            "workspace_backend_unavailable"
        );
        assert!(git.recorded().is_empty());
        assert_eq!(layerfs_binding.backend, WorkspaceBackendKind::Layerfs);
    }

    #[tokio::test]
    async fn routes_create_and_lifecycle_strictly_by_backend_kind() {
        let git = Arc::new(StubBackend::new(WorkspaceBackendKind::GitWorktree));
        let mut lfs_stub = StubBackend::new(WorkspaceBackendKind::Layerfs);
        lfs_stub.fail_ensure_ready = true;
        let lfs = Arc::new(lfs_stub);
        let router = WorkspaceBackendRouter::new(git.clone()).with_layerfs(Some(lfs.clone()));
        let tid = ThreadId::new("t2");

        let git_binding = router
            .prepare_worktree_for(WorkspaceBackendKind::GitWorktree, "/repo", &tid, None, None)
            .await
            .expect("git prepare");
        let lfs_binding = router
            .prepare_worktree_for(WorkspaceBackendKind::Layerfs, "/repo", &tid, None, None)
            .await
            .expect("layerfs prepare");

        router.ensure_ready(&git_binding).expect("git ready");
        let err = router
            .ensure_ready(&lfs_binding)
            .expect_err("layerfs fail-closed");
        assert_eq!(err.code(), "workspace_mount_unavailable");

        router
            .validate_managed_workspace(Path::new("/repo"), &tid, &git_binding)
            .expect("git validate");
        router
            .validate_managed_workspace(Path::new("/repo"), &tid, &lfs_binding)
            .expect("lfs validate");

        router.remove_worktree(&lfs_binding).await.expect("lfs remove");
        router.remove_worktree(&git_binding).await.expect("git remove");

        assert_eq!(
            git.recorded(),
            vec![
                "GitWorktree:prepare:t2".to_owned(),
                "GitWorktree:ensure_ready".to_owned(),
                "GitWorktree:validate:t2".to_owned(),
                format!("GitWorktree:remove:{}", git_binding.root_path),
            ]
        );
        assert_eq!(
            lfs.recorded(),
            vec![
                "Layerfs:prepare:t2".to_owned(),
                "Layerfs:ensure_ready".to_owned(),
                "Layerfs:validate:t2".to_owned(),
                format!("Layerfs:remove:{}", lfs_binding.root_path),
            ]
        );
    }
}
