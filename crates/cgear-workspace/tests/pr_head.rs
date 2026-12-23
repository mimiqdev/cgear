#![cfg(unix)]

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

use cgear_workspace::{
    PullRequestInfo, PullRequestState, parse_github_pr_json, pr_head::fetch_pr_head,
};
use serde_json::json;
use uuid::Uuid;

fn git(dir: &Path, args: &[&str]) -> String {
    let result = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{args:?} {}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap().trim().to_owned()
}

struct Fixture(PathBuf);
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("cgear-pr-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        for name in ["source", "fork", "client"] {
            let dir = root.join(name);
            fs::create_dir(&dir).unwrap();
            git(&dir, &["init", "-q", "-b", "topic"]);
            git(
                &dir,
                &[
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=fixture@example.invalid",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "--allow-empty",
                    "-qm",
                    name,
                ],
            );
        }
        let client = root.join("client");
        fs::write(
            client.join(".git/transport"),
            r#"#!/bin/sh
case "$2" in
  "git-upload-pack 'team/repo.git'") dir=source ;;
  "git-upload-pack 'dev/fork.git'") dir=fork ;;
  *) exit 1 ;;
esac
echo "$dir" >> .git/fetched
exec git upload-pack "../$dir"
"#,
        )
        .unwrap();
        git(&client, &["config", "core.sshCommand", "sh .git/transport"]);
        git(&client, &["config", "ssh.variant", "simple"]);
        git(
            &client,
            &[
                "remote",
                "add",
                "origin",
                "git@github.example.invalid:team/repo.git",
            ],
        );
        fs::write(client.join(".git/FETCH_HEAD"), "original\n").unwrap();
        fs::write(client.join("private"), "uncommitted").unwrap();
        Self(root)
    }
    fn pr(&self) -> PullRequestInfo {
        let head = git(&self.0.join("source"), &["rev-parse", "HEAD"]);
        parse_github_pr_json(
            "team/repo",
            &json!({
                "number":45,"state":"OPEN","headRefOid":head,"headRefName":"topic",
                "isCrossRepository":false,"headRepository":{"nameWithOwner":"team/repo"},
                "url":"https://github.example.invalid/team/repo/pull/45"
            }),
        )
        .unwrap()
    }
}

#[test]
fn verified_tip_leaves_checkout_tracking_and_fetch_head_untouched() {
    let tmp = Fixture::new();
    let client = tmp.0.join("client");
    let mut pr = tmp.pr();
    git(
        &tmp.0.join("source"),
        &["update-ref", "refs/pull/45/head", "HEAD"],
    );
    let refs = git(&client, &["show-ref"]);
    assert_eq!(fetch_pr_head(&client, &pr).unwrap(), pr.head_sha.unwrap());
    pr.head_sha = Some("a".repeat(40));
    assert!(
        fetch_pr_head(&client, &pr)
            .unwrap_err()
            .to_string()
            .contains("changed")
    );
    assert_eq!(
        fs::read_to_string(client.join(".git/fetched")).unwrap(),
        "source\nsource\n"
    );
    assert_eq!(git(&client, &["show-ref"]), refs);
    assert_eq!(
        fs::read_to_string(client.join("private")).unwrap(),
        "uncommitted"
    );
    assert_eq!(
        fs::read_to_string(client.join(".git/FETCH_HEAD")).unwrap(),
        "original\n"
    );
}

#[test]
fn missing_pr_ref_requires_a_verified_open_source_branch() {
    let tmp = Fixture::new();
    let client = tmp.0.join("client");
    let mut pr = tmp.pr();
    for state in [PullRequestState::Closed, PullRequestState::Merged] {
        pr.state = state;
        assert!(fetch_pr_head(&client, &pr).is_err());
    }
    pr.state = PullRequestState::Open;
    pr.is_cross_repository = None;
    assert!(fetch_pr_head(&client, &pr).is_err());
    pr.is_cross_repository = Some(false);
    assert_eq!(
        fetch_pr_head(&client, &pr).unwrap(),
        pr.head_sha.clone().unwrap()
    );
    pr.is_cross_repository = Some(true);
    pr.head_repository_name_with_owner = Some("dev/fork".into());
    assert!(fetch_pr_head(&client, &pr).is_err());
    git(
        &client,
        &[
            "remote",
            "add",
            "reviewer",
            "git@github.example.invalid:dev/fork.git",
        ],
    );
    pr.head_sha = Some(git(&tmp.0.join("fork"), &["rev-parse", "HEAD"]));
    assert_eq!(fetch_pr_head(&client, &pr).unwrap(), pr.head_sha.unwrap());
    assert!(
        fs::read_to_string(client.join(".git/fetched"))
            .unwrap()
            .ends_with("source\nfork\n")
    );
    assert_eq!(
        git(&client, &["for-each-ref", "refs/remotes", "refs/cgear"]),
        ""
    );
}

#[test]
fn mismatched_repository_host_number_or_missing_sha_never_fetches() {
    let tmp = Fixture::new();
    let client = tmp.0.join("client");
    for url in [
        "https://github.example.invalid/other/repo/pull/45",
        "https://github.other.invalid/team/repo/pull/45",
        "https://github.example.invalid/team/repo/pull/46",
    ] {
        let mut pr = tmp.pr();
        pr.url = url.into();
        assert!(fetch_pr_head(&client, &pr).is_err());
    }
    let mut pr = tmp.pr();
    pr.head_sha = None;
    assert!(fetch_pr_head(&client, &pr).is_err());
    assert!(!client.join(".git/fetched").exists());
}
