//! Feature branch naming follows packages/shared/src/git.ts at 739704f1.
use crate::vcs;
use anyhow::{Result, ensure};
use std::{collections::HashSet, path::Path};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

fn preferred(subject: &str) -> String {
    let mut slug = String::new();
    let mut folded = String::new();
    for ch in subject.chars() {
        match ch {
            'Ŀ' | 'ŀ' | 'Ł' | 'ł' => folded.push('l'),
            'ŉ' | 'Ŋ' | 'ŋ' => folded.push('n'),
            'Đ' | 'đ' | 'Ð' | 'ð' => folded.push('d'),
            'ß' | 'ẞ' => folded.push_str("ss"),
            'Ø' | 'ø' => folded.push('o'),
            'Æ' | 'æ' => folded.push_str("ae"),
            'Œ' | 'œ' => folded.push_str("oe"),
            'Þ' | 'þ' => folded.push_str("th"),
            'Ħ' | 'ħ' => folded.push('h'),
            'ı' => folded.push('i'),
            'ĸ' => folded.push('q'),
            'Ŧ' | 'ŧ' => folded.push('t'),
            _ => folded.push(ch),
        }
    }
    for ch in folded.nfkd().filter(|&c| !is_combining_mark(c)) {
        let c = match ch.to_ascii_lowercase() {
            '\'' | '"' | '`' => continue,
            c @ ('a'..='z' | '0'..='9' | '_' | '/') => c,
            _ => '-',
        };
        if slug.is_empty() && matches!(c, '-' | '_' | '/') {
            continue;
        }
        if matches!(c, '-' | '/') && slug.ends_with(c) {
            continue;
        }
        slug.push(c);
        if slug.len() == 64 {
            break;
        }
    }
    let slug = slug.trim_end_matches(['-', '_', '/']);
    if slug.is_empty() {
        "feature/update".into()
    } else if slug.contains('/') {
        slug.into()
    } else {
        format!("feature/{slug}")
    }
}

fn available(subject: &str, names: impl Iterator<Item = String>) -> String {
    let mut refs = HashSet::new();
    let mut parents = HashSet::new();
    for name in names {
        let name = name.to_ascii_lowercase();
        for (slash, _) in name.match_indices('/') {
            parents.insert(name[..slash].to_owned());
        }
        refs.insert(name);
    }
    let base = preferred(subject);
    let mut parts = base.split('/').peekable();
    let mut result = String::new();
    while let Some(part) = parts.next() {
        if !result.is_empty() {
            result.push('/');
        }
        result.push_str(part);
        let prefix = result.len();
        let mut suffix = 2;
        while refs.contains(&result) || (parts.peek().is_none() && parents.contains(&result)) {
            result.truncate(prefix);
            result.push_str(&format!("-{suffix}"));
            suffix += 1;
        }
    }
    result
}

pub(crate) fn checkout(
    root: &Path,
    branch: Option<&str>,
    message: &str,
    stage_all: bool,
) -> Result<String> {
    let head = vcs::current_head(root);
    let changes = vcs::git_status(root)?;
    ensure!(
        changes
            .entries
            .iter()
            .any(|entry| entry.staged || stage_all),
        "No changes selected. Stage files or select Stage all before creating a feature branch."
    );
    let refs = vcs::run_git_stdout(
        root,
        &["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"],
    )?;
    // Do not suggest a name already published on our push remote.
    let remote_refs = if let Some(remote) = vcs::primary_remote(root) {
        let strip = remote.split('/').count() + 2;
        vcs::run_git_stdout(
            root,
            &[
                "for-each-ref",
                &format!("--format=%(refname:strip={strip})"),
                &format!("refs/remotes/{remote}/"),
            ],
        )?
    } else {
        String::new()
    };
    let name = available(
        message.lines().next().unwrap_or_default(),
        refs.lines()
            .chain(remote_refs.lines())
            .chain(branch)
            .map(str::to_owned),
    );
    ensure!(
        vcs::current_branch(root).as_deref() == branch && vcs::current_head(root) == head,
        "Checkout changed before branch creation. Refresh and review changes."
    );
    // -b refuses races with concurrent creators. Do not inherit tracking from
    // the starting branch, even if branch.autoSetupMerge is set to always.
    let mut args = vec!["checkout", "--no-track", "-b", name.as_str()];
    if let Some(sha) = head.as_deref() {
        args.push(sha);
    }
    args.push("--");
    vcs::run_git_stdout(root, &args)?;
    vcs::invalidate_vcs_cache(root);
    ensure!(
        vcs::current_branch(root).as_deref() == Some(&name) && vcs::current_head(root) == head,
        "Checkout changed after creating {name}. Review the new branch before continuing."
    );
    Ok(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn names_avoid_collisions_with_leaves_and_directories() {
        let refs = ["Feature", "feature-2/test/nested", "feature-2/test-2"];
        assert_eq!(
            available("Tést", refs.into_iter().map(str::to_owned)),
            "feature-2/test-3"
        );
        assert_eq!(preferred(" fix//It's ready! "), "fix/its-ready");
        assert_eq!(preferred("Łódź Straße"), "feature/lodz-strasse");
        assert_eq!(preferred("修复问题"), "feature/update");
    }
}
