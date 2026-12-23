use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use cgear_contracts::{ThreadId, WorkspaceBackendKind, WorkspaceBinding, WorkspaceMode};
use cgear_workspace::{GitWorktreeBackend, branch_name_for_thread, worktree_path_for_thread};

struct TestDir {
    path: PathBuf,
}

impl TestDir {
    fn new(label: &str) -> Self {
        let path =
            std::env::temp_dir().join(format!("cgear-task-folder-{label}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self { path }
    }

    fn join(&self, relative: &str) -> PathBuf {
        self.path.join(relative)
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn git_output(cwd: &Path, args: &[&str]) -> Output {
    Command::new("git")
        .current_dir(cwd)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap_or_else(|error| panic!("failed to run git {:?}: {error}", args))
}

fn git(cwd: &Path, args: &[&str]) -> String {
    let output = git_output(cwd, args);
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

fn init_repo(dir: &Path) {
    fs::create_dir_all(dir).expect("create repo dir");
    git(dir, &["init", "-q"]);
    git(dir, &["config", "user.name", "Test User"]);
    git(dir, &["config", "user.email", "test@example.com"]);
    git(dir, &["config", "commit.gpgsign", "false"]);
    git(dir, &["config", "maintenance.auto", "false"]);
}

fn write_and_commit(dir: &Path, files: &[(&str, &str)], message: &str) -> String {
    for (relative, content) in files {
        let path = dir.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        fs::write(path, content).expect("write file");
    }
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-qm", message]);
    git(dir, &["rev-parse", "HEAD"])
}

fn branch_exists(repo: &Path, branch: &str) -> bool {
    let ref_name = format!("refs/heads/{branch}");
    git_output(repo, &["show-ref", "--verify", "--quiet", &ref_name])
        .status
        .success()
}

fn worktree_count(repo: &Path) -> usize {
    git(repo, &["worktree", "list", "--porcelain"])
        .lines()
        .filter(|line| line.starts_with("worktree "))
        .count()
}

fn write_hook(repo: &Path, hooks: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    fs::create_dir_all(hooks).expect("create hooks dir");
    let hook = hooks.join("post-checkout");
    fs::write(&hook, format!("#!/bin/sh\n{body}")).expect("write hook");
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).expect("chmod hook");
    git(repo, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
}

fn backend_with_root(temp: &TestDir) -> (GitWorktreeBackend, PathBuf) {
    let worktrees_root = temp.join("worktrees");
    fs::create_dir_all(&worktrees_root).expect("create worktrees root");
    let canonical = fs::canonicalize(&worktrees_root).expect("canonical worktrees root");
    (GitWorktreeBackend::new(worktrees_root), canonical)
}

#[tokio::test]
async fn prepare_task_folder_isolates_plain_container_and_preserves_hierarchy() {
    let temp = TestDir::new("plain-layout");
    let workspace = temp.join("workspace");
    fs::create_dir_all(&workspace).unwrap();
    fs::write(workspace.join("shared.txt"), "shared\n").unwrap();

    let repo_app = workspace.join("packages/app");
    init_repo(&repo_app);
    let app_base = write_and_commit(&repo_app, &[("app.txt", "app\n")], "app base");
    fs::write(repo_app.join("app.txt"), "dirty app\n").unwrap();
    fs::write(repo_app.join("untracked.txt"), "untracked\n").unwrap();

    let repo_api = workspace.join("services/api");
    init_repo(&repo_api);
    let api_base = write_and_commit(&repo_api, &[("api.txt", "api\n")], "api base");

    let repo_web = workspace.join("web");
    init_repo(&repo_web);
    let web_base = write_and_commit(&repo_web, &[("web.txt", "web\n")], "web base");

    let (backend, canonical_worktrees) = backend_with_root(&temp);
    let thread_id = ThreadId::new("thread_multi001");
    let branch = branch_name_for_thread(&thread_id);
    let repositories = vec![
        "services/api".to_owned(),
        "packages/app".to_owned(),
        "web".to_owned(),
    ];
    let binding: WorkspaceBinding = backend
        .prepare_task_folder(workspace.to_str().unwrap(), &thread_id, None, None, &repositories)
        .await
        .expect("prepare task folder");

    let expected_root = worktree_path_for_thread(&canonical_worktrees, &thread_id);
    assert_eq!(binding.mode, WorkspaceMode::Worktree);
    assert_eq!(binding.backend, WorkspaceBackendKind::GitWorktree);
    assert_eq!(PathBuf::from(&binding.root_path), expected_root);
    assert_eq!(binding.branch, Some(branch.clone()));
    assert_eq!(binding.base_commit, None);
    assert_eq!(binding.repositories, repositories);
    assert!(cgear_contracts::WorkspaceBackend::remove_worktree(&backend, &binding)
        .await.unwrap_err().to_string().contains("multi-repository"));

    let root = PathBuf::from(&binding.root_path);
    assert!(root.is_dir());
    assert!(!root.join("shared.txt").exists());
    assert!(fs::symlink_metadata(root.join("shared.txt")).is_err());
    assert!(fs::symlink_metadata(root.join(".git")).is_err());

    for (repo, relative, base, file, content) in [
        (&repo_app, "packages/app", &app_base, "app.txt", "app\n"),
        (&repo_api, "services/api", &api_base, "api.txt", "api\n"),
        (&repo_web, "web", &web_base, "web.txt", "web\n"),
    ] {
        let target = root.join(relative);
        assert!(target.is_dir(), "missing target {}", target.display());
        assert_eq!(git(&target, &["rev-parse", "HEAD"]), *base);
        assert_eq!(git(&target, &["branch", "--show-current"]), branch);
        assert_eq!(fs::read_to_string(target.join(file)).unwrap(), content);
        assert!(
            fs::symlink_metadata(target.join(".git"))
                .unwrap()
                .file_type()
                .is_file(),
            "{} should be a linked worktree",
            target.display()
        );
        assert!(branch_exists(repo, &branch));
        assert_eq!(
            git(repo, &["rev-parse", &format!("refs/heads/{branch}")]),
            *base
        );
        assert_eq!(worktree_count(repo), 2);
        assert!(
            git(repo, &["worktree", "list", "--porcelain"]).contains(target.to_str().unwrap())
        );
    }

    // Dirty and untracked source files stay in the original checkouts and never reach worktrees.
    assert_eq!(
        fs::read_to_string(repo_app.join("app.txt")).unwrap(),
        "dirty app\n"
    );
    assert_eq!(
        fs::read_to_string(repo_app.join("untracked.txt")).unwrap(),
        "untracked\n"
    );
    assert_eq!(
        fs::read_to_string(root.join("packages/app/app.txt")).unwrap(),
        "app\n"
    );
    assert!(!root.join("packages/app/untracked.txt").exists());
    assert_eq!(
        fs::read_to_string(workspace.join("shared.txt")).unwrap(),
        "shared\n"
    );
    assert_eq!(git(&repo_app, &["rev-parse", "HEAD"]), app_base);
    assert_eq!(git(&repo_api, &["rev-parse", "HEAD"]), api_base);
    assert_eq!(git(&repo_web, &["rev-parse", "HEAD"]), web_base);
}

#[tokio::test]
async fn prepare_task_folder_creates_git_project_root_from_base_ref_and_subrepos_from_head() {
    let temp = TestDir::new("git-root");
    let project = temp.join("project");
    init_repo(&project);
    let main_branch = git(&project, &["branch", "--show-current"]);
    let main_base = write_and_commit(
        &project,
        &[(".gitignore", "child/\n"), ("base.txt", "base\n")],
        "base",
    );
    git(&project, &["checkout", "-q", "-b", "release"]);
    let release_base = write_and_commit(&project, &[("release.txt", "release\n")], "release");
    git(&project, &["checkout", "-q", &main_branch]);

    let child = project.join("child");
    init_repo(&child);
    let child_head = write_and_commit(&child, &[("child.txt", "child\n")], "child");
    fs::write(project.join("base.txt"), "dirty project\n").unwrap();
    fs::write(project.join("untracked.txt"), "untracked\n").unwrap();

    let (backend, canonical_worktrees) = backend_with_root(&temp);
    let thread_id = ThreadId::new("thread_gitroot1");
    let branch = branch_name_for_thread(&thread_id);
    let binding = backend
        .prepare_task_folder(
            project.to_str().unwrap(),
            &thread_id,
            Some("release"), None,
            &["child".to_owned()],
        )
        .await
        .expect("prepare task folder from git project root");

    let expected_root = worktree_path_for_thread(&canonical_worktrees, &thread_id);
    assert_eq!(PathBuf::from(&binding.root_path), expected_root);
    assert_eq!(binding.branch, Some(branch.clone()));
    assert_eq!(binding.base_commit.as_deref(), Some(release_base.as_str()));

    assert_eq!(git(&expected_root, &["branch", "--show-current"]), branch);
    assert_eq!(git(&expected_root, &["rev-parse", "HEAD"]), release_base);
    assert_eq!(
        fs::read_to_string(expected_root.join("release.txt")).unwrap(),
        "release\n"
    );
    assert_eq!(
        fs::read_to_string(expected_root.join("base.txt")).unwrap(),
        "base\n"
    );
    assert!(!expected_root.join("untracked.txt").exists());

    let child_target = expected_root.join("child");
    assert_eq!(git(&child_target, &["branch", "--show-current"]), branch);
    assert_eq!(git(&child_target, &["rev-parse", "HEAD"]), child_head);
    assert_eq!(
        fs::read_to_string(child_target.join("child.txt")).unwrap(),
        "child\n"
    );
    assert_eq!(
        git(&project, &["rev-parse", &format!("refs/heads/{branch}")]),
        release_base
    );
    assert_eq!(
        git(&child, &["rev-parse", &format!("refs/heads/{branch}")]),
        child_head
    );
    assert_ne!(release_base, child_head);

    // The original project checkout stays on its branch with local work intact.
    assert_eq!(git(&project, &["rev-parse", "HEAD"]), main_base);
    assert_eq!(
        fs::read_to_string(project.join("base.txt")).unwrap(),
        "dirty project\n"
    );
    assert_eq!(
        fs::read_to_string(project.join("untracked.txt")).unwrap(),
        "untracked\n"
    );
}

#[tokio::test]
async fn prepare_task_folder_rejects_invalid_selections_without_creating_anything() {
    let temp = TestDir::new("validation");
    let workspace = temp.join("workspace");
    fs::create_dir_all(&workspace).unwrap();

    let repo_a = workspace.join("repo-a");
    init_repo(&repo_a);
    let repo_a_base = write_and_commit(&repo_a, &[("a.txt", "a\n")], "a");

    let docs = workspace.join("docs");
    fs::create_dir_all(&docs).unwrap();
    fs::write(docs.join("note.txt"), "note\n").unwrap();

    let empty_repo = workspace.join("empty-repo");
    init_repo(&empty_repo);

    let deep_repo = workspace.join("deep/level/repo");
    init_repo(&deep_repo);
    write_and_commit(&deep_repo, &[("deep.txt", "deep\n")], "deep");

    let outside = temp.join("outside-repo");
    init_repo(&outside);
    write_and_commit(&outside, &[("outside.txt", "outside\n")], "outside");
    std::os::unix::fs::symlink(&outside, workspace.join("escape")).unwrap();
    std::os::unix::fs::symlink(&repo_a, workspace.join("alias-a")).unwrap();

    let nested_outer = workspace.join("nested");
    init_repo(&nested_outer);
    write_and_commit(&nested_outer, &[("outer.txt", "outer\n")], "outer");
    let nested_inner = nested_outer.join("inner");
    init_repo(&nested_inner);
    write_and_commit(&nested_inner, &[("inner.txt", "inner\n")], "inner");

    fs::write(
        workspace.join("workspace.code-workspace"),
        serde_json::json!({
            "folders": [
                {"path": "docs"}
            ]
        })
        .to_string(),
    )
    .unwrap();

    let (backend, canonical_worktrees) = backend_with_root(&temp);
    let workspace_arg = workspace.to_str().unwrap();
    let outside_arg = outside.to_str().unwrap().to_owned();

    let cases: Vec<(&str, Vec<String>, &str)> = vec![
        ("thread_empty001", vec![], "at least one"),
        ("thread_esc00002", vec!["../outside-repo".into()], "escapes"),
        ("thread_abs00003", vec![outside_arg.clone()], "escapes"),
        (
            "thread_deep0004",
            vec!["deep/level/repo".into()],
            "not tracked",
        ),
        ("thread_miss0005", vec!["missing".into()], "not tracked"),
        (
            "thread_plain006",
            vec!["docs".into()],
            "not a git repository",
        ),
        ("thread_empty007", vec!["empty-repo".into()], "no commits"),
        (
            "thread_dup00008",
            vec!["repo-a".into(), "alias-a".into()],
            "duplicate",
        ),
        (
            "thread_dup00009",
            vec!["repo-a".into(), "repo-a".into()],
            "duplicate",
        ),
        (
            "thread_over0010",
            vec!["nested".into(), "nested/inner".into()],
            "overlapping",
        ),
        ("thread_escl0011", vec!["escape".into()], "escapes"),
    ];

    for (raw_thread, repositories, expected) in cases {
        let thread_id = ThreadId::new(raw_thread);
        let branch = branch_name_for_thread(&thread_id);
        let target = worktree_path_for_thread(&canonical_worktrees, &thread_id);
        let error = backend
            .prepare_task_folder(workspace_arg, &thread_id, None, None, &repositories)
            .await
            .expect_err(&format!("selection {repositories:?} should fail"));
        let text = error.to_string();
        assert!(
            text.contains(expected),
            "selection {repositories:?}: expected '{expected}' in '{text}'"
        );
        assert!(
            fs::symlink_metadata(&target).is_err(),
            "selection {repositories:?} created {}",
            target.display()
        );
        assert!(!branch_exists(&repo_a, &branch));
        assert!(!branch_exists(&nested_outer, &branch));
        assert!(!branch_exists(&nested_inner, &branch));
        assert_eq!(worktree_count(&repo_a), 1);
        assert_eq!(worktree_count(&nested_outer), 1);
        assert_eq!(worktree_count(&nested_inner), 1);
        assert_eq!(git(&repo_a, &["rev-parse", "HEAD"]), repo_a_base);
        let _ = &empty_repo;
    }
}

#[tokio::test]
async fn prepare_task_folder_rejects_base_ref_for_plain_container() {
    let temp = TestDir::new("plain-base-ref");
    let workspace = temp.join("workspace");
    let repo = workspace.join("repo-a");
    init_repo(&repo);
    let base = write_and_commit(&repo, &[("a.txt", "a\n")], "a");
    let (backend, canonical_worktrees) = backend_with_root(&temp);
    let thread_id = ThreadId::new("thread_bref0001");
    let branch = branch_name_for_thread(&thread_id);
    let target = worktree_path_for_thread(&canonical_worktrees, &thread_id);

    let error = backend
        .prepare_task_folder(
            workspace.to_str().unwrap(),
            &thread_id,
            Some("main"), None,
            &["repo-a".to_owned()],
        )
        .await
        .expect_err("base ref must be disabled for a plain container");
    let text = error.to_string();
    assert!(text.contains("base_ref"), "{text}");
    assert!(text.contains("non-Git"), "{text}");
    assert!(fs::symlink_metadata(&target).is_err());
    assert!(!branch_exists(&repo, &branch));
    assert_eq!(worktree_count(&repo), 1);
    assert_eq!(git(&repo, &["rev-parse", "HEAD"]), base);
}

#[tokio::test]
async fn failed_second_repository_cleans_up_and_safe_retry_succeeds() {
    let temp = TestDir::new("second-fails");
    let workspace = temp.join("workspace");
    let app = workspace.join("packages/app");
    init_repo(&app);
    let app_base = write_and_commit(&app, &[("app.txt", "app\n")], "app");
    fs::write(app.join("app.txt"), "dirty app\n").unwrap();
    let api = workspace.join("services/api");
    init_repo(&api);
    let api_base = write_and_commit(&api, &[("api.txt", "api\n")], "api");

    let hooks = temp.join("hooks-api");
    write_hook(&api, &hooks, "exit 1\n");

    let (backend, canonical_worktrees) = backend_with_root(&temp);
    let thread_id = ThreadId::new("thread_fail0001");
    let branch = branch_name_for_thread(&thread_id);
    let target = worktree_path_for_thread(&canonical_worktrees, &thread_id);
    let repositories = vec!["packages/app".to_owned(), "services/api".to_owned()];

    let error = backend
        .prepare_task_folder(workspace.to_str().unwrap(), &thread_id, None, None, &repositories)
        .await
        .expect_err("failing second repository hook must fail");
    let text = error.to_string();
    assert!(text.contains("git worktree add failed"), "{text}");
    assert!(!text.contains("cleanup failed"), "{text}");
    assert!(fs::symlink_metadata(&target).is_err());
    assert!(!branch_exists(&app, &branch));
    assert!(!branch_exists(&api, &branch));
    assert_eq!(worktree_count(&app), 1);
    assert_eq!(worktree_count(&api), 1);
    assert_eq!(
        fs::read_to_string(app.join("app.txt")).unwrap(),
        "dirty app\n"
    );
    assert_eq!(git(&app, &["rev-parse", "HEAD"]), app_base);
    assert_eq!(git(&api, &["rev-parse", "HEAD"]), api_base);

    fs::remove_file(hooks.join("post-checkout")).unwrap();
    let retried = backend
        .prepare_task_folder(workspace.to_str().unwrap(), &thread_id, None, None, &repositories)
        .await
        .expect("safe retry after complete cleanup succeeds");
    assert_eq!(PathBuf::from(&retried.root_path), target);
    assert_eq!(retried.branch, Some(branch.clone()));
    assert_eq!(
        git(
            &target.join("packages/app"),
            &["branch", "--show-current"]
        ),
        branch
    );
    assert_eq!(
        git(&target.join("services/api"), &["branch", "--show-current"]),
        branch
    );
    assert_eq!(
        fs::read_to_string(target.join("packages/app/app.txt")).unwrap(),
        "app\n"
    );
    assert_eq!(
        fs::read_to_string(target.join("services/api/api.txt")).unwrap(),
        "api\n"
    );
    assert_eq!(worktree_count(&app), 2);
    assert_eq!(worktree_count(&api), 2);
}

#[tokio::test]
async fn failed_subrepository_rolls_back_git_project_worktree_and_branch() {
    let temp = TestDir::new("git-root-failure");
    let project = temp.join("project");
    init_repo(&project);
    let project_base = write_and_commit(
        &project,
        &[(".gitignore", "child/\n"), ("base.txt", "base\n")],
        "base",
    );
    fs::write(project.join("base.txt"), "dirty project\n").unwrap();
    let child = project.join("child");
    init_repo(&child);
    let child_base = write_and_commit(&child, &[("child.txt", "child\n")], "child");

    let hooks = temp.join("hooks-child");
    write_hook(&child, &hooks, "exit 1\n");
    let (backend, canonical_worktrees) = backend_with_root(&temp);
    let thread_id = ThreadId::new("thread_proj0001");
    let branch = branch_name_for_thread(&thread_id);
    let target = worktree_path_for_thread(&canonical_worktrees, &thread_id);

    let error = backend
        .prepare_task_folder(
            project.to_str().unwrap(),
            &thread_id,
            None, None,
            &["child".to_owned()],
        )
        .await
        .expect_err("failing child hook must fail the task folder");
    let text = error.to_string();
    assert!(text.contains("git worktree add failed"), "{text}");
    assert!(!text.contains("cleanup failed"), "{text}");
    assert!(fs::symlink_metadata(&target).is_err());
    assert!(!branch_exists(&project, &branch));
    assert!(!branch_exists(&child, &branch));
    assert_eq!(worktree_count(&project), 1);
    assert_eq!(worktree_count(&child), 1);
    assert_eq!(
        fs::read_to_string(project.join("base.txt")).unwrap(),
        "dirty project\n"
    );
    assert_eq!(git(&project, &["rev-parse", "HEAD"]), project_base);
    assert_eq!(git(&child, &["rev-parse", "HEAD"]), child_base);

    fs::remove_file(hooks.join("post-checkout")).unwrap();
    let retried = backend
        .prepare_task_folder(
            project.to_str().unwrap(),
            &thread_id,
            None, None,
            &["child".to_owned()],
        )
        .await
        .expect("retry succeeds after project and child rollback");
    assert_eq!(PathBuf::from(&retried.root_path), target);
    assert_eq!(retried.base_commit.as_deref(), Some(project_base.as_str()));
    assert_eq!(
        git(&target.join("child"), &["branch", "--show-current"]),
        branch
    );
    assert_eq!(
        git(&target.join("child"), &["rev-parse", "HEAD"]),
        child_base
    );
}

#[tokio::test]
async fn failed_second_repository_preserves_changes_and_rejects_unsafe_retry() {
    let temp = TestDir::new("preserve");
    let workspace = temp.join("workspace");
    let repo_a = workspace.join("repo-a");
    init_repo(&repo_a);
    let base_a = write_and_commit(&repo_a, &[("a.txt", "a\n")], "a");
    let repo_b = workspace.join("repo-b");
    init_repo(&repo_b);
    let base_b = write_and_commit(&repo_b, &[("b.txt", "b\n")], "b");

    let hooks = temp.join("hooks-b");
    write_hook(&repo_b, &hooks, "echo saved > local.txt\nexit 1\n");
    let (backend, canonical_worktrees) = backend_with_root(&temp);
    let thread_id = ThreadId::new("thread_keep0001");
    let branch = branch_name_for_thread(&thread_id);
    let target = worktree_path_for_thread(&canonical_worktrees, &thread_id);
    let repositories = vec!["repo-a".to_owned(), "repo-b".to_owned()];

    let error = backend
        .prepare_task_folder(workspace.to_str().unwrap(), &thread_id, None, None, &repositories)
        .await
        .expect_err("modified failed worktree must be preserved");
    let text = error.to_string();
    assert!(text.contains("cleanup failed"), "{text}");
    assert!(text.contains("preserved"), "{text}");
    assert!(text.contains(&branch), "{text}");

    let preserved = target.join("repo-b");
    assert_eq!(
        fs::read_to_string(preserved.join("local.txt")).unwrap(),
        "saved\n"
    );
    assert!(branch_exists(&repo_b, &branch));
    assert!(!branch_exists(&repo_a, &branch));
    assert!(fs::symlink_metadata(target.join("repo-a")).is_err());
    assert_eq!(worktree_count(&repo_a), 1);
    assert_eq!(worktree_count(&repo_b), 2);
    assert!(
        git(&repo_b, &["worktree", "list", "--porcelain"])
            .contains(preserved.to_str().unwrap())
    );
    assert_eq!(git(&repo_a, &["rev-parse", "HEAD"]), base_a);
    assert_eq!(git(&repo_b, &["rev-parse", "HEAD"]), base_b);

    fs::remove_file(hooks.join("post-checkout")).unwrap();
    let retry_error = backend
        .prepare_task_folder(workspace.to_str().unwrap(), &thread_id, None, None, &repositories)
        .await
        .expect_err("unsafe retry over preserved artifacts must be refused");
    let retry_text = retry_error.to_string();
    assert!(retry_text.contains("already exists"), "{retry_text}");
    assert_eq!(
        fs::read_to_string(preserved.join("local.txt")).unwrap(),
        "saved\n"
    );
    assert!(branch_exists(&repo_b, &branch));
    assert!(!branch_exists(&repo_a, &branch));
    assert_eq!(worktree_count(&repo_a), 1);
    assert_eq!(worktree_count(&repo_b), 2);
}

#[tokio::test]
async fn prepare_task_folder_protects_existing_directories_and_branches() {
    let temp = TestDir::new("existing");
    let workspace = temp.join("workspace");
    let repo_a = workspace.join("repo-a");
    init_repo(&repo_a);
    write_and_commit(&repo_a, &[("a.txt", "a\n")], "a");
    let repo_b = workspace.join("repo-b");
    init_repo(&repo_b);
    let base_b = write_and_commit(&repo_b, &[("b.txt", "b\n")], "b");

    let (backend, canonical_worktrees) = backend_with_root(&temp);
    let workspace_arg = workspace.to_str().unwrap();
    let repositories = vec!["repo-a".to_owned(), "repo-b".to_owned()];

    let dir_thread = ThreadId::new("thread_dir00001");
    let dir_target = worktree_path_for_thread(&canonical_worktrees, &dir_thread);
    fs::create_dir_all(&dir_target).unwrap();
    fs::write(dir_target.join("keep.txt"), "user data\n").unwrap();
    let error = backend
        .prepare_task_folder(workspace_arg, &dir_thread, None, None, &repositories)
        .await
        .expect_err("existing directory must be protected");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(
        fs::read_to_string(dir_target.join("keep.txt")).unwrap(),
        "user data\n"
    );
    assert!(!branch_exists(&repo_a, &branch_name_for_thread(&dir_thread)));
    assert!(!branch_exists(&repo_b, &branch_name_for_thread(&dir_thread)));
    assert_eq!(worktree_count(&repo_a), 1);
    assert_eq!(worktree_count(&repo_b), 1);

    let link_thread = ThreadId::new("thread_link0002");
    let link_target = worktree_path_for_thread(&canonical_worktrees, &link_thread);
    let missing = temp.join("missing-target");
    std::os::unix::fs::symlink(&missing, &link_target).unwrap();
    let error = backend
        .prepare_task_folder(workspace_arg, &link_thread, None, None, &repositories)
        .await
        .expect_err("broken symlink target must be protected");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(fs::read_link(&link_target).unwrap(), missing);
    assert!(!branch_exists(&repo_a, &branch_name_for_thread(&link_thread)));
    assert!(!branch_exists(&repo_b, &branch_name_for_thread(&link_thread)));

    let branch_thread = ThreadId::new("thread_brn00003");
    let branch = branch_name_for_thread(&branch_thread);
    git(&repo_b, &["branch", &branch, &base_b]);
    let branch_target = worktree_path_for_thread(&canonical_worktrees, &branch_thread);
    let error = backend
        .prepare_task_folder(workspace_arg, &branch_thread, None, None, &repositories)
        .await
        .expect_err("existing branch in a selected repository must be protected");
    assert!(error.to_string().contains("already exists"), "{error}");
    assert_eq!(
        git(&repo_b, &["rev-parse", &format!("refs/heads/{branch}")]),
        base_b
    );
    assert!(!branch_exists(&repo_a, &branch));
    assert!(fs::symlink_metadata(&branch_target).is_err());
    assert_eq!(worktree_count(&repo_a), 1);
    assert_eq!(worktree_count(&repo_b), 1);
}

#[tokio::test]
async fn prepare_task_folder_rejects_occupied_nested_target_and_rolls_back_project() {
    let temp = TestDir::new("occupied-nested");
    let project = temp.join("project");
    init_repo(&project);
    let project_base = write_and_commit(
        &project,
        &[("child/tracked.txt", "tracked by parent\n"), ("base.txt", "base\n")],
        "base",
    );
    let child = project.join("child");
    init_repo(&child);
    write_and_commit(
        &child,
        &[("tracked.txt", "tracked by parent\n"), ("child.txt", "child\n")],
        "child",
    );
    fs::write(project.join("base.txt"), "dirty project\n").unwrap();

    let (backend, canonical_worktrees) = backend_with_root(&temp);
    let thread_id = ThreadId::new("thread_nest0001");
    let branch = branch_name_for_thread(&thread_id);
    let target = worktree_path_for_thread(&canonical_worktrees, &thread_id);

    let error = backend
        .prepare_task_folder(
            project.to_str().unwrap(),
            &thread_id,
            None, None,
            &["child".to_owned()],
        )
        .await
        .expect_err("nested target occupied by the project checkout must fail");
    let text = error.to_string();
    assert!(text.contains("already exists"), "{text}");
    assert!(!text.contains("cleanup failed"), "{text}");
    assert!(fs::symlink_metadata(&target).is_err());
    assert!(!branch_exists(&project, &branch));
    assert!(!branch_exists(&child, &branch));
    assert_eq!(worktree_count(&project), 1);
    assert_eq!(worktree_count(&child), 1);
    assert_eq!(
        fs::read_to_string(project.join("base.txt")).unwrap(),
        "dirty project\n"
    );
    assert_eq!(git(&project, &["rev-parse", "HEAD"]), project_base);
}

#[tokio::test]
async fn failed_child_checkout_protects_its_parent_but_not_clean_siblings() {
    let temp = TestDir::new("keep-parent");
    let project = temp.join("project");
    init_repo(&project);
    write_and_commit(&project, &[(".gitignore", "repos/\n")], "project");
    let sibling = project.join("repos/sibling");
    let child = project.join("repos/child");
    for repo in [&sibling, &child] {
        init_repo(repo);
        write_and_commit(repo, &[("tracked", "base\n")], "base");
    }
    write_hook(&child, &temp.join("hooks"), "echo keep > tracked\nexit 1\n");
    let (backend, root) = backend_with_root(&temp);
    let id = ThreadId::new("thread_keep_parent");
    let branch = branch_name_for_thread(&id);
    let target = worktree_path_for_thread(&root, &id);
    let error = backend
        .prepare_task_folder(
            project.to_str().unwrap(),
            &id,
            None, None,
            &["repos/sibling".to_owned(), "repos/child".to_owned()],
        )
        .await
        .expect_err("child hook rejected checkout")
        .to_string();

    assert!(error.contains("holds a retained checkout"), "{error}");
    assert!(error.contains(target.join("repos/child").to_str().unwrap()));
    assert_eq!(fs::read_to_string(target.join("repos/child/tracked")).unwrap(), "keep\n");
    assert_eq!(fs::read_to_string(child.join("tracked")).unwrap(), "base\n");
    assert!(!target.join("repos/sibling").exists());
    for repo in [&project, &child] {
        assert!(branch_exists(repo, &branch));
        assert_eq!(worktree_count(repo), 2);
    }
    assert!(!branch_exists(&sibling, &branch));
    assert_eq!(worktree_count(&sibling), 1);
}

#[tokio::test]
async fn inspect_task_folder_distinguishes_local_work_from_reachable_commits() {
    for git_root in [false, true] {
        let temp = TestDir::new("inspect");
        let project = temp.join("project");
        if git_root {
            init_repo(&project);
            write_and_commit(&project, &[("root", "root\n")], "root");
        }
        let repo = project.join("packages/api");
        init_repo(&repo);
        write_and_commit(&repo, &[("tracked", "base\n"), (".gitignore", "build\n")], "base");
        let (backend, _) = backend_with_root(&temp);
        let id = ThreadId::new("thread_inspect");
        let binding = backend
            .prepare_task_folder(project.to_str().unwrap(), &id, None, None, &["packages/api".into()])
            .await.unwrap();
        let root = Path::new(&binding.root_path);
        let target = root.join("packages/api");
        let inspect = || backend.inspect_task_folder(&project, &id, &binding).unwrap();
        let initial = inspect();
        assert_eq!(initial.checkouts.len(), if git_root { 2 } else { 1 });
        assert!(initial.blockers.is_empty());
        assert!(initial.checkouts.iter().all(|row| row.blockers.is_empty()), "{initial:?}");
        git(&repo, &["worktree", "lock", target.to_str().unwrap()]);
        assert_eq!(inspect().checkouts[0].blockers, ["Worktree locked"]);
        git(&repo, &["worktree", "unlock", target.to_str().unwrap()]);
        fs::write(target.join("build"), "ignored").unwrap();
        assert_eq!(inspect().checkouts[0].blockers, ["Local changes or extra files"]);
        fs::remove_file(target.join("build")).unwrap();
        let sha = write_and_commit(&target, &[("tracked", "local\n")], "local");
        assert!(inspect().checkouts[0].blockers[0].contains("outside source HEAD"));
        git(&repo, &["update-ref", "refs/remotes/test/topic", &sha]);
        assert!(inspect().checkouts[0].blockers.is_empty());
        git(&target, &["checkout", "--detach"]);
        assert_eq!(inspect().checkouts[0].blockers, ["Branch changed"]);
        fs::write(root.join("packages/other"), "keep").unwrap();
        let extra = inspect();
        if git_root {
            assert_eq!(extra.checkouts[1].blockers, ["Local changes or extra files"]);
        } else {
            assert_eq!(extra.blockers, ["Extra files in the task folder"]);
        }
        assert_eq!(fs::read_to_string(target.join("tracked")).unwrap(), "local\n");
        assert_eq!(worktree_count(&repo), 2);
        assert!(backend.inspect_task_folder(&project, &ThreadId::new("other"), &binding).is_err());
        let mut invalid = binding.clone();
        invalid.repositories = vec!["../other".into()];
        assert!(backend.inspect_task_folder(&project, &id, &invalid).is_err());
        fs::rename(&target, root.join("moved")).unwrap();
        assert_eq!(inspect().checkouts[0].blockers, ["Could not verify checkout"]);
    }
}

#[tokio::test]
async fn named_branch_conflict_in_last_repository_leaves_no_partial_checkout() {
    let temp = TestDir::new("named-conflict");
    let project = temp.join("project");
    let api = project.join("api");
    let web = project.join("web");
    for repo in [&project, &api, &web] {
        init_repo(repo);
        write_and_commit(repo, &[("README", "base")], "base");
    }
    let branch = "feature/review";
    git(&web, &["branch", branch]);
    let original = git(&web, &["rev-parse", branch]);
    let (backend, root) = backend_with_root(&temp);
    let thread = ThreadId::new("thread_conflict");
    let result = backend.prepare_task_folder(
        project.to_str().unwrap(), &thread, None, Some(branch), &["api".into(), "web".into()],
    ).await;
    assert!(result.is_err());
    assert!(!worktree_path_for_thread(&root, &thread).exists());
    assert!(!branch_exists(&project, branch));
    assert!(!branch_exists(&api, branch));
    assert_eq!(git(&web, &["rev-parse", branch]), original);
    for repo in [&project, &api, &web] {
        assert_eq!(worktree_count(repo), 1);
    }
}
