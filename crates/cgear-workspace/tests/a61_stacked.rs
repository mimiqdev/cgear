use cgear_workspace::{GitStackedActionRequest, GitStackedActionResult, stacked};
use serde_json::{Value, json};
use std::{fs, path::PathBuf, process::Command};

struct Repo(PathBuf);
impl Drop for Repo {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
impl Repo {
    fn new() -> Self {
        let repo = Self(std::env::temp_dir().join(format!("a61-{}", uuid::Uuid::new_v4())));
        fs::create_dir(&repo.0).unwrap();
        repo.git(&["init", "-b", "main"]);
        repo.git(&["config", "user.name", "fixture"]);
        repo.git(&["config", "user.email", "fixture@example.invalid"]);
        repo.git(&["config", "commit.gpgsign", "false"]);
        repo.git(&["config", "push.autoSetupRemote", "false"]);
        repo.git(&["config", "push.default", "simple"]);
        repo.git(&["config", "core.hooksPath", ".git/hooks"]);
        fs::write(repo.0.join("a"), "first").unwrap();
        repo
    }
    fn git(&self, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(args)
            .current_dir(&self.0)
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().into()
    }
    fn run(&self, input: Value) -> GitStackedActionResult {
        let req: GitStackedActionRequest = serde_json::from_value(input).unwrap();
        stacked::run(&self.0, req)
    }
    fn initial(&self) {
        let res = self.run(
            json!({"action":"commit","expectedBranch":"main","stageAll":true,"message":"initial"}),
        );
        assert!(res.ok, "{res:?}");
    }
}
#[test]
fn stale_branch_empty_message_and_detached_push_do_not_stage() {
    let r = Repo::new();
    for (branch, message) in [("feature", "stale"), ("main", " ")] {
        let res=r.run(json!({"action":"commit_push","expectedBranch":branch,"stageAll":true,"message":message}));
        assert!(!res.ok);
        assert_eq!(res.steps[0].step, "prepare");
        assert_eq!(r.git(&["ls-files"]), "");
    }
    r.initial();
    r.git(&["switch", "--detach"]);
    fs::write(r.0.join("a"), "second").unwrap();
    assert!(
        !r.run(json!({"action":"commit_push","stageAll":true,"message":"detached"}))
            .ok
    );
    assert_eq!(r.git(&["diff", "--cached", "--name-only"]), "");
}
#[test]
fn retry_push_keeps_later_changes_and_does_not_commit_twice() {
    let r = Repo::new();
    let res = r.run(
        json!({"action":"commit_push","expectedBranch":"main","stageAll":true,"message":"first"}),
    );
    assert!(!res.ok);
    assert_eq!(res.steps.last().unwrap().step, "push");
    let sha = res.commit.unwrap();
    fs::write(r.0.join("a"), "later draft").unwrap();
    r.git(&["init", "--bare", ".git/destination"]);
    r.git(&[
        "remote",
        "add",
        "origin",
        r.0.join(".git/destination").to_str().unwrap(),
    ]);
    let mut input = json!({"action":"commit_push","expectedBranch":"main","resume":{"step":"push","commit":sha}});
    input["stageAll"] = json!(true);
    assert!(!r.run(input.clone()).ok);
    input["stageAll"] = json!(false);
    let retry = r.run(input);
    assert!(retry.ok, "{retry:?}");
    assert_eq!(retry.steps.len(), 1);
    assert_eq!(retry.steps[0].step, "push");
    assert_eq!(r.git(&["rev-parse", "origin/main"]), sha);
    assert_eq!(r.git(&["status", "--porcelain"]), "M a");
    assert_eq!(r.git(&["rev-list", "--count", "HEAD"]), "1");
}
#[test]
fn changed_head_blocks_push_and_pr_retries() {
    let r = Repo::new();
    r.initial();
    let old = r.git(&["rev-parse", "HEAD"]);
    r.git(&["commit", "--allow-empty", "-m", "elsewhere"]);
    for step in ["push", "pull_request"] {
        let res=r.run(json!({"action":"commit_push_pr","expectedBranch":"main","resume":{"step":step,"commit":old}}));
        assert!(!res.ok);
        assert!(res.error.unwrap().contains("HEAD changed"));
        assert_eq!(res.steps.len(), 1);
    }
}
#[cfg(unix)]
#[test]
fn checkout_by_post_commit_hook_blocks_push() {
    use std::os::unix::fs::PermissionsExt;
    let r = Repo::new();
    r.initial();
    r.git(&["branch", "another"]);
    let hook = r.0.join(".git/hooks/post-commit");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    fs::write(&hook, "#!/bin/sh\ngit switch another\n").unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(r.0.join("a"), "second").unwrap();
    let res = r.run(
        json!({"action":"commit_push","expectedBranch":"main","message":"second","stageAll":true}),
    );
    assert!(!res.ok);
    assert!(res.error.unwrap().contains("Branch changed"));
    assert_eq!(res.steps.last().unwrap().step, "push");
    assert_eq!(res.commit.unwrap(), r.git(&["rev-parse", "main"]));
}

#[test]
fn progress_follows_execution_and_retry_skips_mutations() {
    let repo = Repo::new();
    let run = |input| {
        let mut phases = Vec::new();
        let request = serde_json::from_value(input).unwrap();
        let result = stacked::run_with_progress(&repo.0, request, |phase, _| phases.push(phase));
        (result, phases)
    };
    let (failed, phases) = run(json!({"action":"commit_push","message":"initial","stageAll":true}));
    assert_eq!(phases, ["prepare", "stage", "commit", "push"]);
    assert!(!failed.ok);
    let (_, retry) = run(json!({"action":"commit_push","expectedBranch":"main",
        "resume":{"step":"push","commit":failed.commit.unwrap()}}));
    assert_eq!(retry, ["prepare", "push"]);
    let (_, invalid) = run(json!({"action":"commit","message":" "}));
    assert_eq!(invalid, ["prepare"]);
}

#[test]
fn observes_failing_hook_without_replaying_commit_or_publishing_trace() {
    use cgear_contracts::GitHookProgress::*;
    use std::os::unix::fs::PermissionsExt;
    let repo = Repo::new();
    let hook = repo.0.join(".git/hooks/pre-commit");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    fs::write(&hook, r#"#!/bin/sh
echo once >> runs
printf '\033[31mChecking files\033[0m\n' >&2
sleep 0.2
echo failed >&2
exit 7
"#).unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    let mut events = vec![];
    let req = serde_json::from_value(json!({
        "action":"commit", "actionId":"a", "message":"private message", "stageAll":true
    })).unwrap();
    let result = stacked::run_with_progress(&repo.0, req, |phase, event| {
        if let Some(event) = event {
            assert_eq!(phase, "commit");
            events.push(event);
        }
    });
    assert!(!result.ok);
    assert_eq!(fs::read_to_string(repo.0.join("runs")).unwrap(), "once\n");
    assert!(matches!(events.first(), Some(HookStarted{hook_name}) if hook_name == "pre-commit"), "{events:?}");
    assert!(events.iter().any(|e| matches!(e, HookOutput{hook_name: Some(name),stream,text}
        if name == "pre-commit" && stream == "stderr" && text == "Checking files")), "{events:?}");
    assert!(events.iter().any(|e| matches!(e, HookFinished{hook_name,exit_code: Some(7),duration_ms}
        if hook_name == "pre-commit" && *duration_ms >= 100)), "{events:?}");
    assert!(!format!("{events:?}").contains("private message"));
}

#[test]
fn immediate_hook_flushes_final_line_before_completion() {
    use cgear_contracts::GitHookProgress::*;
    use std::os::unix::fs::PermissionsExt;
    let repo = Repo::new();
    let hook = repo.0.join(".git/hooks/pre-commit");
    fs::create_dir_all(hook.parent().unwrap()).unwrap();
    fs::write(&hook, "#!/bin/sh\nprintf 'last line' >&2\n").unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    let req = serde_json::from_value(json!({
        "action":"commit", "actionId":"quick", "message":"fast", "stageAll":true
    })).unwrap();
    let mut events = vec![];
    let result = stacked::run_with_progress(&repo.0, req, |_, event| events.extend(event));
    assert!(result.ok, "{result:?}");
    let output = events.iter().position(|e| matches!(e, HookOutput{hook_name: Some(n), text,..}
        if n == "pre-commit" && text == "last line")).unwrap();
    let end = events.iter().position(|e| matches!(e, HookFinished{hook_name,..}
        if hook_name == "pre-commit")).unwrap();
    assert!(output < end, "{events:?}");
}

#[test]
fn feature_commit_checks_selection_and_preserves_base_and_unstaged_files() {
    let r = Repo::new();
    r.initial();
    let old = r.git(&["rev-parse", "HEAD"]);
    let mut req = json!({"action":"commit", "featureBranch":true, "expectedBranch":"main",
        "message":"Résumé changes\n\nDetails"});
    assert!(!r.run(req.clone()).ok);
    fs::write(r.0.join("a"), "staged").unwrap();
    assert!(!r.run(req.clone()).ok);
    assert_eq!(r.git(&["branch","--show-current"]), "main");
    r.git(&["add", "a"]);
    fs::write(r.0.join("a"), "later").unwrap();
    r.git(&["branch", "feature/resume-changes"]);
    req["expectedBranch"] = json!("stale");
    assert!(!r.run(req.clone()).ok);
    req["expectedBranch"] = json!("main");
    let res = r.run(req);
    assert!(res.ok, "{res:?}");
    assert_eq!(res.branch.as_deref(), Some("feature/resume-changes-2"));
    assert_eq!(r.git(&["rev-parse", "main"]), old);
    assert_eq!(r.git(&["show", "HEAD:a"]), "staged");
    assert_eq!(fs::read_to_string(r.0.join("a")).unwrap(), "later");
}

#[test]
fn feature_push_reserves_remote_names_and_does_not_track_main() {
    let r = Repo::new();
    r.initial();
    let old = r.git(&["rev-parse", "HEAD"]);
    r.git(&["init", "--bare", ".git/destination"]);
    r.git(&["remote","add","origin",r.0.join(".git/destination").to_str().unwrap()]);
    r.git(&["push","-u","origin","main","main:refs/heads/feature/change"]);
    r.git(&["config","branch.autoSetupMerge","always"]);
    fs::write(r.0.join("a"), "second").unwrap();
    let res = r.run(json!({"action":"commit_push","featureBranch":true,"expectedBranch":"main",
        "stageAll":true,"message":"Change"}));
    assert!(res.ok, "{res:?}");
    assert_eq!(r.git(&["rev-parse","--abbrev-ref","@{u}"]), "origin/feature/change-2");
    assert_eq!(r.git(&["rev-parse","origin/main"]), old);
    assert_eq!(r.git(&["rev-parse","origin/feature/change"]), old);
    assert_eq!(res.steps.iter().map(|s| &*s.step).collect::<Vec<_>>(), ["branch","stage","commit","push"]);
}

#[test]
fn unborn_and_detached_feature_branches_and_retry_guard() {
    let r = Repo::new();
    let res = r.run(json!({"action":"commit_push","featureBranch":true,"expectedBranch":"main",
        "stageAll":true,"message":"First"}));
    assert_eq!(res.steps.last().unwrap().step, "push", "{res:?}");
    let sha = res.commit.unwrap();
    assert_eq!(r.git(&["branch","--show-current"]), "feature/first");
    let retry = r.run(json!({"action":"commit_push","featureBranch":true,"expectedBranch":"feature/first",
        "resume":{"step":"push","commit":sha}}));
    assert_eq!(retry.steps[0].step, "prepare");
    assert!(!retry.ok);
    r.git(&["switch","--detach"]);
    fs::write(r.0.join("a"), "second").unwrap();
    let res = r.run(json!({"action":"commit","featureBranch":true,"stageAll":true,"message":"Second"}));
    assert!(res.ok, "{res:?}");
    assert_eq!(r.git(&["branch","--show-current"]), "feature/second");
    assert_eq!(r.git(&["rev-parse","HEAD^"]), sha);
}

#[test]
fn exact_selection_keeps_other_partial_staging_and_includes_new_files() {
    let r = Repo::new();
    fs::write(r.0.join("a*.txt"), "before").unwrap();
    r.initial();
    fs::write(r.0.join("a"), "staged").unwrap();
    r.git(&["add", "a"]);
    fs::write(r.0.join("a"), "working").unwrap();
    fs::write(r.0.join("a*.txt"), "intermediate").unwrap();
    r.git(&["--literal-pathspecs", "add", "a*.txt"]);
    fs::write(r.0.join("a*.txt"), "after").unwrap();
    fs::write(r.0.join("another.txt"), "unrelated").unwrap();
    fs::write(r.0.join(":(glob)*"), "literal").unwrap();
    let res = r.run(
        json!({"action":"commit","actionId":"test-selection","expectedBranch":"main",
        "filePaths":["a*.txt",":(glob)*"],"message":"Pick"}),
    );
    assert!(res.ok, "{res:?}");
    assert_eq!(r.git(&["show", "HEAD:a*.txt"]), "after");
    assert_eq!(r.git(&["show", "HEAD::(glob)*"]), "literal");
    assert_eq!(r.git(&["show", "HEAD:a"]), "first");
    assert_eq!(r.git(&["show", ":a"]), "staged");
    assert_eq!(fs::read_to_string(r.0.join("a")).unwrap(), "working");
    assert_eq!(r.git(&["status", "--short"]), "MM a\n?? another.txt");
}

#[test]
fn selection_handles_staged_deletion_and_rename_on_feature_branch() {
    let r = Repo::new();
    fs::write(r.0.join("remove"), "deleted").unwrap();
    r.initial();
    r.git(&["mv", "a", "b"]);
    r.git(&["rm", "remove"]);
    let res = r.run(
        json!({"action":"commit","featureBranch":true,"expectedBranch":"main",
        "filePaths":["b","remove"],"message":"Rename"}),
    );
    assert!(res.ok, "{res:?}");
    assert_eq!(r.git(&["ls-tree", "--name-only", "HEAD"]), "b");
    assert_eq!(r.git(&["status", "--short"]), "");
    assert_eq!(r.git(&["ls-tree", "--name-only", "main"]), "a\nremove");
}

#[test]
fn selection_rejects_stale_ambiguous_or_mixed_inputs_before_checkout() {
    let r = Repo::new();
    r.initial();
    fs::write(r.0.join("a"), "changed").unwrap();
    fs::create_dir(r.0.join("dir")).unwrap();
    fs::write(r.0.join("dir/child"), "unreviewed").unwrap();
    for paths in [
        json!([]),
        json!(["a", "a"]),
        json!(["a", "missing"]),
        json!(["dir/"]),
        json!(["../a"]),
        json!(["*"]),
    ] {
        let res = r.run(
            json!({"action":"commit","featureBranch":true,"expectedBranch":"main",
            "message":"Do not switch","filePaths":paths}),
        );
        assert!(!res.ok && res.steps[0].step == "prepare", "{res:?}");
    }
    let res = r.run(json!({"action":"commit","stageAll":true,"filePaths":["a"],"message":"mixed"}));
    assert!(!res.ok);
    let res = r.run(
        json!({"action":"commit_push","filePaths":["a"],"expectedBranch":"main",
        "resume":{"step":"push","commit":r.git(&["rev-parse","HEAD"])}}),
    );
    assert_eq!(res.steps[0].step, "prepare");
    assert_eq!(r.git(&["branch", "--show-current"]), "main");
    assert_eq!(r.git(&["diff", "--cached", "--name-only"]), "");
}

#[test]
fn selection_on_unborn_branch_and_failing_hook_preserve_index() {
    use std::os::unix::fs::PermissionsExt;
    let r = Repo::new();
    let res = r.run(json!({"action":"commit","filePaths":["a"],"message":"initial"}));
    assert!(res.ok, "{res:?}");
    fs::write(r.0.join("a"), "staged").unwrap();
    r.git(&["add", "a"]);
    fs::write(r.0.join("new"), "untracked").unwrap();
    let hook = r.0.join(".git/hooks/pre-commit");
    fs::write(&hook, "#!/bin/sh\necho rejected >&2\nexit 1\n").unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    let before = fs::read(r.0.join(".git/index")).unwrap();
    let res = r.run(json!({"action":"commit","filePaths":["new"],"message":"blocked"}));
    assert!(!res.ok && res.error.unwrap().contains("rejected"));
    assert_eq!(fs::read(r.0.join(".git/index")).unwrap(), before);
    assert_eq!(r.git(&["status", "--short"]), "M  a\n?? new");
    assert!(!r.0.join(".git/index.lock").exists());
    fs::write(r.0.join(".git/index.lock"), "busy").unwrap();
    assert!(
        !r.run(json!({"action":"commit","filePaths":["new"],"message":"busy"}))
            .ok
    );
    assert_eq!(
        fs::read_to_string(r.0.join(".git/index.lock")).unwrap(),
        "busy"
    );
}

#[test]
fn selection_never_includes_recreated_rename_source() {
    let r = Repo::new();
    r.initial();
    r.git(&["mv", "a", "b"]);
    fs::write(r.0.join("a"), "separate work").unwrap();
    let res = r.run(json!({"action":"commit","filePaths":["b"],"message":"rename"}));
    assert!(!res.ok, "{res:?}");
    assert_eq!(r.git(&["show", "HEAD:a"]), "first");
    assert_eq!(r.git(&["show", ":b"]), "first");
    assert_eq!(fs::read_to_string(r.0.join("a")).unwrap(), "separate work");
}

#[test]
fn selection_from_subdirectory_uses_repo_relative_names_and_rejects_siblings() {
    let r = Repo::new();
    let sub = r.0.join("sub");
    fs::create_dir(&sub).unwrap();
    fs::write(sub.join("a"), "inside").unwrap();
    r.initial();
    fs::write(sub.join("a"), "changed").unwrap();
    fs::write(r.0.join("a"), "outside").unwrap();
    let run = |name| {
        stacked::run(
            &sub,
            serde_json::from_value(
                json!({"action":"commit","filePaths":[name],"message":"nested"}),
            )
            .unwrap(),
        )
    };
    assert!(!run("a").ok);
    let result = run("sub/a");
    assert!(result.ok, "{result:?}");
    assert_eq!(r.git(&["show", "HEAD:a"]), "first");
    assert_eq!(r.git(&["show", "HEAD:sub/a"]), "changed");
}
