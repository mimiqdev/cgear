use serde::{Deserialize, Serialize};

/// Unified thread permission level shared across all providers.
///
/// Ordered from strictest (`ApprovalRequired`) to most permissive (`FullAccess`).
/// Defaults to `ApprovalRequired` (supervised) in mmq-studio.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RuntimeMode {
    #[default]
    ApprovalRequired,
    AutoAcceptEdits,
    Auto,
    FullAccess,
}

impl RuntimeMode {
    pub const fn rank(self) -> u8 {
        match self {
            Self::ApprovalRequired => 0,
            Self::AutoAcceptEdits => 1,
            Self::Auto => 2,
            Self::FullAccess => 3,
        }
    }

    pub const fn is_above(self, ceiling: Self) -> bool {
        self.rank() > ceiling.rank()
    }
}

/// Strictly narrows two runtime modes, returning the less permissive one.
pub const fn narrow_runtime_mode(a: RuntimeMode, b: RuntimeMode) -> RuntimeMode {
    if a.rank() <= b.rank() { a } else { b }
}

/// Interaction mode for a thread turn.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InteractionMode {
    #[default]
    Default,
    Plan,
}
