//! Read-only repository discovery within an already registered project.
use anyhow::Result;
use cgear_contracts::{
    WorkspaceFolderSource as Source, WorkspaceScanFoldersResult, WorkspaceScannedFolder,
};
use serde::Deserialize;
use std::{
    collections::HashSet,
    fs,
    io::Read,
    path::{Path, PathBuf},
};

const MAX_FOLDERS: usize = 128;
const MAX_METADATA: u64 = 1024 * 1024;

#[derive(Deserialize)]
struct Document {
    folders: Vec<Listed>,
}

#[derive(Deserialize)]
struct Listed {
    path: Option<String>,
    name: Option<String>,
}

fn regular(path: &Path) -> Option<String> {
    if !path.symlink_metadata().ok()?.is_file() {
        return None;
    }
    let mut s = String::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_METADATA + 1)
        .read_to_string(&mut s)
        .ok()?;
    (s.len() <= MAX_METADATA as usize).then_some(s)
}

// VS Code workspace files allow comments and trailing commas outside strings.
fn document(text: &str) -> Option<Document> {
    let mut chars = text.trim_start_matches('\u{feff}').chars().peekable();
    let mut json = String::new();
    let mut comma = None;
    while let Some(ch) = chars.next() {
        match ch {
            '/' if chars.peek() == Some(&'/') => {
                chars.by_ref().find(|c| *c == '\n');
                json.push(' ');
                continue;
            }
            '/' if chars.peek() == Some(&'*') => {
                chars.next();
                loop {
                    if chars.next()? == '*' && chars.peek() == Some(&'/') {
                        chars.next();
                        break;
                    }
                }
                json.push(' ');
                continue;
            }
            ']' | '}' => {
                if let Some(index) = comma.take() {
                    json.truncate(index);
                }
            }
            ',' => {
                comma = Some(json.len());
                json.push(',');
                continue;
            }
            _ if ch.is_whitespace() => {
                json.push(ch);
                continue;
            }
            _ => {}
        }
        comma = None;
        json.push(ch);
        if ch == '"' {
            loop {
                let c = chars.next()?;
                json.push(c);
                if c == '\\' {
                    json.push(chars.next()?);
                } else if c == '"' {
                    break;
                }
            }
        }
    }
    serde_json::from_str(&json).ok()
}

fn owns_history(path: &Path, root: &Path) -> bool {
    let git = path.join(".git");
    if git.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        return true;
    }
    let Some(data) = regular(&git) else {
        return false;
    };
    let Some(target) = data.strip_prefix("gitdir: ") else {
        return false;
    };
    let Ok(dir) = path.join(target.trim()).canonicalize() else {
        return false;
    };
    dir.starts_with(root)
        && !dir.join("commondir").exists()
        && dir.join("HEAD").is_file()
        && dir.join("objects").is_dir()
        && dir.join("refs").is_dir()
}

fn entries(dir: &Path) -> Result<Vec<PathBuf>> {
    let mut paths = fs::read_dir(dir)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .collect::<Vec<_>>();
    paths.sort();
    Ok(paths)
}

pub fn scan_project_folders(project: &str) -> Result<WorkspaceScanFoldersResult> {
    let root = fs::canonicalize(project)?;
    let top = entries(&root)?;
    let mut result = WorkspaceScanFoldersResult {
        workspace_root: root.to_string_lossy().into_owned(),
        is_git_repository: root.join(".git").exists(),
        code_workspace_file: None,
        folders: Vec::new(),
    };
    let mut seen = HashSet::new();
    let modules = regular(&root.join(".gitmodules")).unwrap_or_default();
    for line in modules.lines() {
        if let Some((key, value)) = line.split_once('=') {
            if key.trim().eq_ignore_ascii_case("path") {
                if let Ok(path) = root.join(value.trim().trim_matches('"')).canonicalize() {
                    seen.insert(path);
                }
            }
        }
    }
    let mut add = |folders: &mut Vec<WorkspaceScannedFolder>,
                   path: PathBuf,
                   name: Option<String>,
                   source: Source| {
        let Ok(real) = path.canonicalize() else {
            return;
        };
        if !real.starts_with(&root)
            || real == root
            || !real.is_dir()
            || real
                .strip_prefix(&root)
                .unwrap()
                .iter()
                .any(|part| part == ".git")
            || seen.contains(&real)
        {
            return;
        }
        let Some(display) = real.to_str() else { return };
        let git = owns_history(&real, &root);
        if !git && (source == Source::Child || real.join(".git").exists()) {
            return;
        }
        let Some(basename) = real.file_name().and_then(|s| s.to_str()) else {
            return;
        };
        let name = name
            .as_deref()
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .unwrap_or(basename.trim())
            .chars()
            .take(128)
            .collect::<String>();
        if name.is_empty() {
            return;
        }
        folders.push(WorkspaceScannedFolder {
            path: display.into(),
            name,
            is_git_repository: git,
            has_commits: git
                && match crate::vcs::fast_refs::read_current_head(&real) {
                    crate::vcs::fast_refs::FastLookup::Value(head) => head.is_some(),
                    crate::vcs::fast_refs::FastLookup::Fallback => crate::vcs::git_succeeds(
                        &real,
                        &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
                    ),
                },
            source,
        });
        seen.insert(real);
    };
    for file in &top {
        if !file.extension().is_some_and(|s| s == "code-workspace") {
            continue;
        }
        let Some(doc) = regular(file).and_then(|text| document(&text)) else {
            continue;
        };
        result.code_workspace_file = Some(file.to_string_lossy().into_owned());
        for folder in doc.folders {
            if result.folders.len() == MAX_FOLDERS {
                return Ok(result);
            }
            if let Some(path) = folder.path {
                add(
                    &mut result.folders,
                    root.join(path),
                    folder.name,
                    Source::CodeWorkspace,
                );
            }
        }
        break;
    }
    let mix = root.join("mix.exs").exists();
    for path in top {
        if result.folders.len() == MAX_FOLDERS {
            break;
        }
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if matches!(name, ".git" | "node_modules")
            || (mix && name == "deps")
            || !path.symlink_metadata().is_ok_and(|m| m.is_dir())
        {
            continue;
        }
        if path.join(".git").exists() {
            add(&mut result.folders, path, None, Source::Child);
        } else if !name.starts_with('.') {
            for child in entries(&path).unwrap_or_default() {
                if result.folders.len() == MAX_FOLDERS {
                    break;
                }
                if child.symlink_metadata().is_ok_and(|m| m.is_dir())
                    && child
                        .file_name()
                        .and_then(|s| s.to_str())
                        .is_some_and(|s| !s.starts_with('.') && s != "node_modules")
                {
                    add(&mut result.folders, child, None, Source::Child);
                }
            }
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jsonc_preserves_literals_and_rejects_broken_documents() {
        let valid = r#"{"folders":[/* ok */{"path":"a//b","name":"a \"/* / */\" ,]"}, // ok
            ],}"#;
        let doc = document(valid).unwrap();
        assert_eq!(doc.folders[0].path.as_deref(), Some("a//b"));
        assert_eq!(doc.folders[0].name.as_deref(), Some("a \"/* / */\" ,]"));
        assert!(document(r#"{"folders":[] /*"#).is_none());
        assert!(document(r#"{"folders":123}"#).is_none());
    }

    #[test]
    fn missing_entries_do_not_use_the_result_budget() -> Result<()> {
        let root = std::env::temp_dir().join(format!("cgear-scan-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root)?;
        let mut listed = vec![serde_json::json!({"path":"missing"}); 130];
        for i in 0..130 {
            fs::create_dir(root.join(i.to_string()))?;
            listed.push(serde_json::json!({"path":i.to_string()}));
        }
        fs::write(
            root.join("workspace.code-workspace"),
            serde_json::json!({"folders":listed}).to_string(),
        )?;
        let scan = scan_project_folders(root.to_str().unwrap());
        fs::remove_dir_all(&root)?;
        let result = scan?;
        assert_eq!(result.folders.len(), 128);
        assert_eq!(result.folders[127].name, "127");
        Ok(())
    }
}
