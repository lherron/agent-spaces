//! Render Windows script handlers before hashing the staged plugin. Claude
//! expands its plugin root in Git Bash. Codex's Windows runner uses cmd /C.
use super::{Fwd, fwd_at, util::git_bash};
use crate::json::J;
use std::path::Path;

fn missing(name: &str) -> Fwd {
    fwd_at(
        crate::reason!("materialize_io"),
        format!("Windows hooks require {name}"),
    )
}

pub fn bash() -> Result<String, Fwd> {
    let exe = git_bash();
    let path = Path::new(&exe);
    if !path.is_absolute() || !path.is_file() {
        return Err(missing(
            "Git Bash (set CLAUDE_CODE_GIT_BASH_PATH to its absolute path)",
        ));
    }
    Ok(exe)
}

fn python() -> Result<String, Fwd> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("python3.exe"))
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
        .ok_or_else(|| missing("python3.exe on PATH"))
}

pub fn command(script: &str) -> Result<String, Fwd> {
    let exe = match Path::new(script).extension().and_then(|s| s.to_str()) {
        Some("sh") => bash()?,
        Some("py") => python()?,
        _ => return Ok(script.to_owned()),
    };
    Ok(format!(
        r#""{}" "{}""#,
        exe.replace('\\', "/"),
        script.replace('\\', "/")
    ))
}

pub fn claude(config: &mut J) -> Result<(), Fwd> {
    match config {
        J::Arr(items) => {
            for item in items {
                claude(item)?;
            }
        }
        J::Obj(fields) => {
            for (key, value) in fields {
                if key == "command"
                    && let J::Str(s) = value
                    && s.starts_with("${CLAUDE_PLUGIN_ROOT}/")
                {
                    *s = command(s)?;
                } else {
                    claude(value)?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}
