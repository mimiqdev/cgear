use std::fmt;

use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

macro_rules! entity_id {
    ($name:ident, $prefix:expr) => {
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub String);

        impl $name {
            pub fn new(value: impl Into<String>) -> Self {
                Self(value.into())
            }

            pub fn generate() -> Self {
                Self(format!("{}_{}", $prefix, Uuid::new_v4()))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }

        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }

        impl From<String> for $name {
            fn from(value: String) -> Self {
                Self(value)
            }
        }

        impl From<&str> for $name {
            fn from(value: &str) -> Self {
                Self(value.to_owned())
            }
        }
    };
}

entity_id!(EnvironmentId, "env");
entity_id!(ProjectId, "proj");
entity_id!(ThreadId, "thread");
entity_id!(RunId, "run");
entity_id!(TurnItemId, "item");
entity_id!(RequestId, "req");
entity_id!(CommandId, "cmd");
entity_id!(ProviderInstanceId, "prov");
entity_id!(DelegatedTaskId, "task");
entity_id!(SessionId, "sess");
entity_id!(TopicId, "topic");
entity_id!(TopicMemoryEntryId, "tmem");
entity_id!(TopicMemoryHistoryId, "tmemh");
entity_id!(TopicMemoryCandidateId, "tmemc");
entity_id!(TopicAskId, "tqa");
entity_id!(TopicAskGrantId, "tqag");
entity_id!(TopicHandoffId, "tqh");
entity_id!(TopicHandoffGrantId, "tqhg");

/// RFC 3339 UTC timestamp string (millisecond precision).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct IsoDateTime(pub String);

impl IsoDateTime {
    pub fn now() -> Self {
        Self(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true))
    }

    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// Seconds elapsed since this timestamp, or `None` when the value is not a valid
    /// RFC 3339 timestamp.
    pub fn age_secs(&self) -> Option<i64> {
        let parsed = chrono::DateTime::parse_from_rfc3339(&self.0).ok()?;
        let elapsed = chrono::Utc::now()
            .signed_duration_since(parsed.with_timezone(&chrono::Utc));
        Some(elapsed.num_seconds())
    }

    /// Whether this timestamp is no older than `max_age_secs`. Invalid timestamps are
    /// treated as stale.
    pub fn is_within_age_secs(&self, max_age_secs: i64) -> bool {
        self.age_secs().is_some_and(|age| age <= max_age_secs)
    }
}

impl fmt::Display for IsoDateTime {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl AsRef<str> for IsoDateTime {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

impl From<String> for IsoDateTime {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for IsoDateTime {
    fn from(value: &str) -> Self {
        Self(value.to_owned())
    }
}
