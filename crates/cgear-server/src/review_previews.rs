use cgear_contracts::{
    GitDiffScope, ReviewCompletionMode, ReviewDiffFileStat, SessionId, VcsDiffSnapshot,
};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Default)]
pub(crate) struct ReviewPreviews(Arc<Mutex<VecDeque<Entry>>>);

#[derive(PartialEq)]
struct Key {
    owner: (SessionId, String),
    root: String,
    scope: GitDiffScope,
    ignore: bool,
    fingerprints: bool,
}

struct Entry {
    key: Key,
    token: String,
    expires: Instant,
    files: Vec<ReviewDiffFileStat>,
}

impl ReviewPreviews {
    /// Keep locks out of Git reads. Compare against a fresh snapshot so
    /// deletions, staged edits and newly discovered renames force replacement.
    pub(super) fn complete(
        &self,
        owner: (SessionId, String),
        root: String,
        result: &mut VcsDiffSnapshot,
        fingerprints: bool,
        token: Option<String>,
        delta: bool,
    ) {
        if !result.incomplete && token.is_none() {
            return;
        }
        let key = Key {
            owner,
            root,
            scope: result.scope,
            ignore: result.ignore_whitespace,
            fingerprints,
        };
        let Some(files) = result.files.as_mut() else {
            return;
        };
        let mut entries = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        entries.retain(|entry| entry.expires > now);
        if result.incomplete {
            // Oversized previews can always request a full replacement.
            if files.len() > 20_000
                || files
                    .iter()
                    .map(|f| f.path.len() + f.previous_path.as_ref().map_or(0, String::len))
                    .sum::<usize>()
                    > 2_097_152
            {
                return;
            }
            let token = uuid::Uuid::new_v4().to_string();
            if entries.len() >= 16 {
                entries.pop_front();
            }
            result.completion_token = Some(token.clone());
            entries.push_back(Entry {
                key,
                token,
                expires: now + Duration::from_secs(30),
                files: files.clone(),
            });
            return;
        }
        let Some(index) = entries
            .iter()
            .position(|e| Some(&e.token) == token.as_ref() && e.key.owner == key.owner)
        else {
            return;
        };
        let previous = entries.remove(index).unwrap();
        drop(entries);
        if !delta || previous.key != key {
            return;
        }
        let old: HashMap<_, _> = previous
            .files
            .iter()
            .map(|f| (f.path.as_str(), f))
            .collect();
        if files
            .iter()
            .filter(|f| old.get(f.path.as_str()).is_some_and(|o| *o == *f))
            .count()
            != previous.files.len()
        {
            return;
        }
        files.retain(|file| !old.contains_key(file.path.as_str()));
        result.completion_mode = Some(if files.is_empty() {
            ReviewCompletionMode::Unchanged
        } else {
            ReviewCompletionMode::AppendFiles
        });
    }
}
