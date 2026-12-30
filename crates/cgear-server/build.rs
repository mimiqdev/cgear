use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn normalize_sha(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed == "unknown" {
        return None;
    }
    if trimmed.len() < 7 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let short = trimmed[..7].to_owned();
    let full = if trimmed.len() == 40 {
        trimmed
    } else {
        String::new()
    };
    Some((short, full))
}

fn resolve_git_dir(manifest_dir: &Path) -> Option<PathBuf> {
    let dot_git = manifest_dir.join("../../.git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    if dot_git.is_file() {
        let contents = fs::read_to_string(&dot_git).ok()?;
        let raw = contents.lines().find_map(|line| line.strip_prefix("gitdir:"))?.trim();
        let path = PathBuf::from(raw);
        let resolved = if path.is_absolute() {
            path
        } else {
            dot_git.parent()?.join(path)
        };
        if resolved.is_dir() {
            return Some(resolved);
        }
    }
    None
}

fn emit_git_rerun_hints(git_dir: &Path) {
    let head_path = git_dir.join("HEAD");
    if !head_path.exists() {
        return;
    }
    println!("cargo:rerun-if-changed={}", head_path.display());

    let packed_refs = git_dir.join("packed-refs");
    if packed_refs.exists() {
        println!("cargo:rerun-if-changed={}", packed_refs.display());
    }

    let common_dir = fs::read_to_string(git_dir.join("commondir"))
        .ok()
        .map(|raw| {
            let trimmed = raw.trim();
            let path = PathBuf::from(trimmed);
            if path.is_absolute() {
                path
            } else {
                git_dir.join(path)
            }
        });
    if let Some(ref common) = common_dir {
        let common_packed = common.join("packed-refs");
        if common_packed.exists() && common_packed != packed_refs {
            println!("cargo:rerun-if-changed={}", common_packed.display());
        }
    }

    let Ok(head) = fs::read_to_string(&head_path) else {
        return;
    };
    let Some(ref_name) = head.trim().strip_prefix("ref: ") else {
        return;
    };
    let ref_path = git_dir.join(ref_name);
    if ref_path.exists() {
        println!("cargo:rerun-if-changed={}", ref_path.display());
    }
    if let Some(common) = common_dir {
        let common_ref = common.join(ref_name);
        if common_ref.exists() && common_ref != ref_path {
            println!("cargo:rerun-if-changed={}", common_ref.display());
        }
    }
}

fn git_stdout(args: &[&str]) -> Option<String> {
    let output = Command::new("git").args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    String::from_utf8(output.stdout).ok()
}

fn main() {
    println!("cargo:rerun-if-env-changed=CGEAR_GIT_SHA");
    println!("cargo:rerun-if-env-changed=CGEAR_BUILD_TIME");

    let manifest_dir = std::env::var_os("CARGO_MANIFEST_DIR").map(PathBuf::from);
    if let Some(ref dir) = manifest_dir
        && let Some(git_dir) = resolve_git_dir(dir)
    {
        emit_git_rerun_hints(&git_dir);
    }

    let (short_sha, full_sha) = std::env::var("CGEAR_GIT_SHA")
        .ok()
        .and_then(|raw| normalize_sha(&raw))
        .or_else(|| {
            let full = git_stdout(&["rev-parse", "HEAD"]).and_then(|raw| normalize_sha(&raw));
            if full.is_some() {
                full
            } else {
                git_stdout(&["rev-parse", "--short=7", "HEAD"]).and_then(|raw| normalize_sha(&raw))
            }
        })
        .unwrap_or_else(|| ("unknown".to_owned(), String::new()));

    let build_time = std::env::var("CGEAR_BUILD_TIME")
        .ok()
        .map(|s| s.trim().to_owned())
        .unwrap_or_default();

    println!("cargo:rustc-env=CGEAR_GIT_SHA={short_sha}");
    println!("cargo:rustc-env=CGEAR_GIT_SHA_FULL={full_sha}");
    println!("cargo:rustc-env=CGEAR_BUILD_TIME={build_time}");
}
