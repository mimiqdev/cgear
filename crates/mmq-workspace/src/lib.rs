//! Workspace runtime for mmq-studio: Git worktrees, optional LayerFS backend,
//! VCS/diff inspection, filesystem access, checkpoints, and PTY sessions.
//!
//! Wave 1 (P2P3-0) exposes the shared contracts re-exported here; concrete
//! implementations land in Wave 2.

pub use mmq_contracts::{
    CheckpointRecord, CheckpointRollbackSafety, CheckpointStatus, FileContent, FileEntry,
    FileSearchMatch, FileWriteRequest, FileWriteResult, GitChangeEntry, GitChangeStatus,
    GitCommitRequest, GitCommitResult, GitFilePatch, GitStatusSnapshot, TerminalCreateRequest,
    TerminalId, TerminalSessionInfo, WorkspaceBackend, WorkspaceBackendError,
    WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode,
};
