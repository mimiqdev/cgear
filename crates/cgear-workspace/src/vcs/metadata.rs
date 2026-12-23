use super::{DIFF_METADATA_MAX_BYTES, command_failure_from_parts, run_git_bounded};
use anyhow::{Context, Result, ensure};
use cgear_contracts::{ReviewDiffChangeType as Change, ReviewDiffFileStat};
use std::{collections::HashMap, path::Path};

pub(super) fn read(root: &Path, mut args: Vec<String>) -> Result<Vec<ReviewDiffFileStat>> {
    // One Git invocation keeps the change types and numstat rows on the same
    // comparison, even for a changing index. NUL separators preserve tabs and LF.
    let subcommand = args
        .iter()
        .position(|a| a == "diff" || a == "show")
        .context("missing Git diff command")?;
    args.splice(
        subcommand + 1..subcommand + 1,
        ["--relative", "--raw", "--numstat", "-z"].map(String::from),
    );
    args.push("--".into());
    let refs: Vec<_> = args.iter().map(String::as_str).collect();
    let output = run_git_bounded(root, &refs, DIFF_METADATA_MAX_BYTES)?;
    ensure!(
        !output.truncated,
        "Git file metadata exceeds the 16 MiB limit"
    );
    if !output.status.success() {
        return Err(command_failure_from_parts(
            &refs,
            output.status,
            &output.stderr,
        ));
    }
    parse(std::str::from_utf8(&output.stdout).context("Git file names must be UTF-8")?)
}

fn parse(raw: &str) -> Result<Vec<ReviewDiffFileStat>> {
    let mut fields = raw.split_terminator('\0');
    let mut types = HashMap::new();
    let mut files = Vec::new();
    while let Some(field) = fields.next() {
        if field.starts_with(':') {
            let kind = field
                .split_ascii_whitespace()
                .next_back()
                .context("missing Git status")?;
            let first = fields.next().context("missing raw path")?;
            let path = if kind.starts_with(['R', 'C']) {
                fields.next().context("missing rename target")?
            } else {
                first
            };
            types.insert(path, kind);
            continue;
        }
        let mut stat = field.splitn(3, '\t');
        let added = stat.next().context("missing additions")?;
        let deleted = stat.next().context("missing deletions")?;
        let mut path = stat.next().context("missing numstat path")?;
        let mut previous_path = None;
        if path.is_empty() {
            previous_path = Some(fields.next().context("missing original path")?.to_owned());
            path = fields.next().context("missing updated path")?;
        }
        let change_type = match types.get(path).copied() {
            Some("A") => Change::New,
            Some("D") => Change::Deleted,
            Some("R100") => Change::RenamePure,
            _ if previous_path.is_some() => Change::RenameChanged,
            _ => Change::Change,
        };
        let binary = added == "-" && deleted == "-";
        files.push(ReviewDiffFileStat {
            path: path.to_owned(),
            previous_path,
            change_type,
            binary,
            additions: if binary { 0 } else { added.parse()? },
            deletions: if binary { 0 } else { deleted.parse()? },
        });
    }
    Ok(files)
}

use super::{
    build_review_diff_args, normalized_slash_path, patch_is_binary, quote_git_path,
    resolve_comparison,
};
use cgear_contracts::{
    GitDiffScope, GitFilePatch, REVIEW_FILE_GROUP_LIMIT, ReviewDiffGroup, ReviewDiffGroupRequest,
};

/// A group never returns a partial section. A missing path is a signal for the
/// client to use its standalone read, including for untracked files.
pub fn git_diff_group(root: &Path, request: &ReviewDiffGroupRequest) -> Result<ReviewDiffGroup> {
    ensure!(
        (1..=REVIEW_FILE_GROUP_LIMIT).contains(&request.files.len()),
        "Expected 1 to 32 files"
    );
    let mut paths = Vec::new();
    let mut wanted = HashMap::new();
    for file in &request.files {
        let previous = file.previous_path.as_deref().unwrap_or(&file.path);
        for path in [previous, &file.path] {
            ensure!(
                !path.is_empty() && normalized_slash_path(path)? == path,
                "Invalid file path"
            );
            if !paths.iter().any(|p| p == path) {
                paths.push(path.to_string());
            }
        }
        let header = format!(
            "diff --git {} {}",
            quote_git_path(&format!("a/{previous}")),
            quote_git_path(&format!("b/{}", file.path))
        );
        ensure!(
            wanted.insert(header, file.path.clone()).is_none(),
            "Duplicate or ambiguous file in group"
        );
    }
    let comparison = resolve_comparison(
        root,
        request.scope,
        request.target_ref.as_deref(),
        request.base_ref.as_deref(),
    )?;
    let mut args = build_review_diff_args(
        comparison.subcommand,
        request.ignore_whitespace,
        &comparison.compare_args,
        &paths,
    );
    args.splice(0..0, ["-c", "core.quotePath=true"].map(String::from));
    let cmd = args
        .iter()
        .position(|a| a == "show" || a == "diff")
        .unwrap();
    args.insert(cmd + 1, "--relative".into());
    let refs: Vec<_> = args.iter().map(String::as_str).collect();
    let output = run_git_bounded(root, &refs, 120_000)?;
    if !output.truncated && !output.status.success() {
        return Err(command_failure_from_parts(
            &refs,
            output.status,
            &output.stderr,
        ));
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut offsets = text
        .match_indices("diff --git ")
        .filter_map(|(i, _)| (i == 0 || text.as_bytes()[i - 1] == b'\n').then_some(i))
        .collect::<Vec<_>>();
    if !output.truncated {
        offsets.push(text.len());
    }
    let mut patches = Vec::new();
    for pair in offsets.windows(2) {
        let section = &text[pair[0]..pair[1]];
        let Some(path) = section.lines().next().and_then(|line| wanted.remove(line)) else {
            continue;
        };
        patches.push(GitFilePatch {
            path,
            staged: request.scope == GitDiffScope::Staged,
            binary: patch_is_binary(section),
            patch: section.to_owned(),
            truncated: false,
        });
    }
    Ok(ReviewDiffGroup {
        patches,
        truncated: output.truncated,
    })
}
