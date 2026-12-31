//! Project script discovery, settings merge, and lifecycle role resolution.

use std::collections::HashSet;

use cgear_contracts::{ProjectScript, ProjectScriptSettings, ProjectScriptsSnapshot, ThreadId};
use cgear_core::{ProjectionStore, SettingsStore};
use cgear_workspace::filesystem;

use crate::http_ws::{ApiError, AppState};
use crate::workspace_api::resolve_thread_workspace_root;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SetupMode {
    Wait,
    Async,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SetupScript {
    pub(crate) script: ProjectScript,
    pub(crate) mode: SetupMode,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ProjectScriptRoles {
    pub(crate) setup: Option<SetupScript>,
    pub(crate) settle: Option<ProjectScript>,
    pub(crate) setup_candidates: usize,
    pub(crate) settle_candidates: usize,
}

impl ProjectScriptRoles {
    fn duplicate_role_warnings(&self) -> Vec<String> {
        let mut warnings = Vec::new();
        if self.setup_candidates > 1 {
            if let Some(setup) = &self.setup {
                let behavior = match setup.mode {
                    SetupMode::Wait => "setup waits for it to exit",
                    SetupMode::Async => "setup does not wait for it",
                };
                warnings.push(format!(
                    "{} scripts enable setup; only the first enabled script, {:?}, is selected ({behavior}).",
                    self.setup_candidates, setup.script.name
                ));
            }
        }
        if self.settle_candidates > 1 {
            if let Some(settle) = &self.settle {
                warnings.push(format!(
                    "{} scripts enable settle; only the first enabled script, {:?}, is selected.",
                    self.settle_candidates, settle.name
                ));
            }
        }
        warnings
    }
}

/// Resolves the first setup and settle role from the merged script list.
///
/// T3 selects the first `runOnWorktreeCreate` script and the first
/// `runOnSettle === true` script. Setup waits only when `async` is explicitly
/// false; an omitted value keeps the upstream default of asynchronous setup.
pub(crate) fn resolve_project_script_roles(scripts: &[ProjectScript]) -> ProjectScriptRoles {
    let mut setup = None;
    let mut setup_candidates = 0;
    let mut settle = None;
    let mut settle_candidates = 0;
    for script in scripts {
        if script.options.run_on_worktree_create {
            setup_candidates += 1;
            if setup.is_none() {
                let mode = if script.options.asynchronous == Some(false) {
                    SetupMode::Wait
                } else {
                    SetupMode::Async
                };
                setup = Some(SetupScript {
                    script: script.clone(),
                    mode,
                });
            }
        }
        if script.options.run_on_settle == Some(true) {
            settle_candidates += 1;
            if settle.is_none() {
                settle = Some(script.clone());
            }
        }
    }
    ProjectScriptRoles {
        setup,
        settle,
        setup_candidates,
        settle_candidates,
    }
}

fn merge_project_scripts(
    mut snapshot: ProjectScriptsSnapshot,
    settings: ProjectScriptSettings,
) -> ProjectScriptsSnapshot {
    snapshot.revision = settings.revision;
    let overrides: HashSet<_> = settings
        .scripts
        .iter()
        .map(|script| script.name.to_lowercase())
        .collect();
    snapshot
        .scripts
        .retain(|entry| !overrides.contains(&entry.name.to_lowercase()));
    snapshot.scripts.splice(..0, settings.scripts);
    snapshot
}

/// Loads the project scripts for the thread's current checkout and merges settings overrides.
pub(crate) async fn load_project_scripts(
    state: &AppState,
    thread_id: &ThreadId,
) -> Result<ProjectScriptsSnapshot, ApiError> {
    let root = resolve_thread_workspace_root(state, thread_id).await?;
    let settings = {
        let db = state.db();
        let thread = ProjectionStore::get_thread_shell(db.connection(), thread_id)
            .map_err(|err| ApiError::internal(err.to_string()))?
            .ok_or_else(|| ApiError::not_found("Thread not found"))?;
        let effective_pid =
            ProjectionStore::resolve_effective_project_id(db.connection(), &thread)
                .map_err(|err| ApiError::internal(err.to_string()))?
                .ok_or_else(|| {
                    ApiError::new(
                        axum::http::StatusCode::CONFLICT,
                        "topic_no_bound_project",
                        "Topic has no bound project. Bind a project first.",
                        false,
                    )
                })?;
        SettingsStore::get_project_scripts(db.connection(), &effective_pid)
            .map_err(|err| ApiError::internal(err.to_string()))?
    };
    let discovered =
        tokio::task::spawn_blocking(move || filesystem::discover_project_scripts(root))
            .await
            .map_err(|err| ApiError::internal(err.to_string()))?
            .map_err(|err| map_workspace_err("fs_error", err))?;
    let mut snapshot = merge_project_scripts(discovered, settings);
    snapshot.setup = crate::worktree_setup::snapshot(state.db().connection(), thread_id)
        .map_err(|err| ApiError::internal(err.to_string()))?;
    let roles = resolve_project_script_roles(&snapshot.scripts);
    snapshot.warnings.extend(roles.duplicate_role_warnings());
    Ok(snapshot)
}

fn map_workspace_err(code: &'static str, err: anyhow::Error) -> ApiError {
    let message = err.to_string();
    let lower = message.to_lowercase();
    let status = if lower.contains("escapes workspace root")
        || lower.contains("must be relative")
        || lower.contains("nul byte")
        || lower.contains("symlink")
        || lower.contains("not a file")
        || lower.contains("not a directory")
        || lower.contains("must name a file")
        || lower.contains("cannot be empty")
        || lower.contains("invalid branch")
        || lower.contains("nested .git")
        || lower.contains("refusing to discard")
    {
        axum::http::StatusCode::BAD_REQUEST
    } else if err
        .downcast_ref::<std::io::Error>()
        .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        || lower.contains("no such file")
        || lower.contains("not found")
    {
        axum::http::StatusCode::NOT_FOUND
    } else {
        axum::http::StatusCode::INTERNAL_SERVER_ERROR
    };
    ApiError::new(status, code, message, status.is_server_error())
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::{ProjectScriptIcon, ProjectScriptOptions};

    fn options(
        run_on_worktree_create: bool,
        asynchronous: Option<bool>,
        run_on_settle: Option<bool>,
    ) -> ProjectScriptOptions {
        ProjectScriptOptions {
            icon: ProjectScriptIcon::Play,
            run_on_worktree_create,
            run_on_settle,
            asynchronous,
            ..Default::default()
        }
    }

    fn script(
        name: &str,
        command: &str,
        source: &str,
        options: ProjectScriptOptions,
    ) -> ProjectScript {
        ProjectScript {
            options,
            id: format!("{source}:{name}"),
            name: name.to_owned(),
            command: command.to_owned(),
            source: source.to_owned(),
        }
    }

    #[test]
    fn merge_keeps_settings_first_and_replaces_repository_names_case_insensitively() {
        let discovered = ProjectScriptsSnapshot {
            setup: None,
            revision: "repo-revision-ignored".to_owned(),
            warnings: vec![".cgear.json: invalid script at index 3.".to_owned()],
            scripts: vec![
                script("Dev", "cargo run", "cgear", options(false, None, None)),
                script(
                    "Override",
                    "repo override",
                    "cgear",
                    options(false, None, None),
                ),
                script("Lint", "cargo clippy", "cgear", options(false, None, None)),
            ],
        };
        let settings = ProjectScriptSettings {
            revision: "settings-revision".to_owned(),
            scripts: vec![
                script(
                    "override",
                    "settings override",
                    "settings",
                    options(true, Some(false), Some(true)),
                ),
                script(
                    "Settings Extra",
                    "settings extra",
                    "settings",
                    options(false, None, None),
                ),
            ],
        };

        let merged = merge_project_scripts(discovered, settings);
        assert_eq!(merged.revision, "settings-revision");
        assert_eq!(
            merged.warnings,
            vec![".cgear.json: invalid script at index 3.".to_owned()]
        );
        let names: Vec<_> = merged
            .scripts
            .iter()
            .map(|item| item.name.as_str())
            .collect();
        assert_eq!(names, vec!["override", "Settings Extra", "Dev", "Lint"]);
        assert_eq!(merged.scripts[0].source, "settings");
        assert_eq!(merged.scripts[0].command, "settings override");
        assert_eq!(merged.scripts[2].command, "cargo run");
    }

    #[test]
    fn role_resolution_selects_first_setup_and_settle_and_classifies_wait_async() {
        let scripts = vec![
            script("Idle", "echo idle", "cgear", options(false, None, None)),
            script(
                "SettleFirst",
                "echo settle first",
                "cgear",
                options(false, None, Some(true)),
            ),
            script(
                "SetupAsync",
                "echo setup async",
                "cgear",
                options(true, None, Some(false)),
            ),
            script(
                "SetupWait",
                "echo setup wait",
                "settings",
                options(true, Some(false), Some(true)),
            ),
            script(
                "SettleExtra",
                "echo settle extra",
                "settings",
                options(false, Some(true), Some(true)),
            ),
        ];

        let roles = resolve_project_script_roles(&scripts);
        let setup = roles.setup.as_ref().expect("setup role");
        assert_eq!(setup.script.name, "SetupAsync");
        assert_eq!(setup.mode, SetupMode::Async);
        assert_eq!(roles.setup_candidates, 2);
        assert_eq!(
            roles.settle.as_ref().map(|item| item.name.as_str()),
            Some("SettleFirst")
        );
        assert_eq!(roles.settle_candidates, 3);

        let warnings = roles.duplicate_role_warnings();
        assert_eq!(warnings.len(), 2);
        assert!(warnings[0].contains("2 scripts enable setup"));
        assert!(warnings[0].contains("\"SetupAsync\""));
        assert!(warnings[0].contains("setup does not wait for it"));
        assert!(warnings[1].contains("3 scripts enable settle"));
        assert!(warnings[1].contains("\"SettleFirst\""));

        let wait_only = vec![script(
            "OnlyWait",
            "echo wait",
            "cgear",
            options(true, Some(false), None),
        )];
        let wait_roles = resolve_project_script_roles(&wait_only);
        assert_eq!(
            wait_roles.setup.as_ref().map(|setup| setup.mode),
            Some(SetupMode::Wait)
        );
        assert!(wait_roles.settle.is_none());
        assert!(wait_roles.duplicate_role_warnings().is_empty());

        let default_async = vec![script(
            "DefaultAsync",
            "echo default async",
            "cgear",
            options(true, None, None),
        )];
        let async_roles = resolve_project_script_roles(&default_async);
        assert_eq!(
            async_roles.setup.as_ref().map(|setup| setup.mode),
            Some(SetupMode::Async)
        );
        assert_eq!(async_roles.setup_candidates, 1);
        assert!(async_roles.duplicate_role_warnings().is_empty());
    }

    #[test]
    fn duplicate_role_warnings_never_include_commands_or_preview_credentials() {
        let mut first = script(
            "Dev",
            "echo command-secret-123",
            "settings",
            options(true, Some(false), Some(true)),
        );
        first.options.preview_url =
            Some("https://preview-user:preview-secret-456@example.test".to_owned());
        first.options.auto_open_preview = Some(true);
        let second = script(
            "Cleanup",
            "curl -H 'Authorization: settle-secret-789' https://example.test",
            "cgear",
            options(true, None, Some(true)),
        );
        let roles = resolve_project_script_roles(&[first, second]);
        let warnings = roles.duplicate_role_warnings();
        let text = warnings.join("\n");
        assert_eq!(warnings.len(), 2);
        assert!(text.contains("2 scripts enable setup"));
        assert!(text.contains("\"Dev\""));
        assert!(text.contains("setup waits for it to exit"));
        assert!(text.contains("2 scripts enable settle"));
        for secret in [
            "command-secret-123",
            "preview-secret-456",
            "settle-secret-789",
            "curl",
            "echo",
            "https://",
        ] {
            assert!(!text.contains(secret), "warning leaked {secret}: {text}");
        }
    }
}
