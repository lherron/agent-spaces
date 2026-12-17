//! The shell startup files that fix a seat's PATH after the operator's own rc
//! files have rebuilt it: hide the commands a space excludes, and on macOS put
//! the git guard first. Only seats get these files, never the operator's shells.
use super::materialize::atomic_write;
use super::plan::{Launch, Plan};
use super::spaces::path_exclude;
use super::{Fwd, fwd, fwd_at};
use crate::reads::jspath::join;
use std::collections::HashSet;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::Path;
use std::time::{Duration, SystemTime};

#[cfg(target_os = "macos")]
const GIT_GUARD: &str = include_str!("git-guard.sh");

const BODY: &str = r#"
() {
  emulate -L zsh
  setopt extendedglob
  local _prae_root="$ZDOTDIR/farm"
  local _prae_dir _prae_name _prae_key _prae_farm _prae_tmp _prae_entry _prae_link
  local -a _prae_path
  local -i _prae_hit
  command /bin/mkdir -p -- "$_prae_root" || return
  for _prae_dir in "${path[@]}"; do
    # An inherited farm still needs the source's freshness check.
    if [[ $_prae_dir == "$_prae_root/"* && -L $_prae_dir ]]; then
      _prae_dir=${_prae_dir:t}
      _prae_dir=${_prae_dir//\%2f//}
      _prae_dir=${_prae_dir//\%25/%}
    fi
    if [[ ! -d $_prae_dir || -z $_prae_dir ]]; then
      _prae_path+=("$_prae_dir")
      continue
    fi
    _prae_hit=0
    for _prae_name in "${_prae_deny[@]}"; do
      [[ -x "$_prae_dir/$_prae_name" && ! -d "$_prae_dir/$_prae_name" ]] && _prae_hit=1
    done
    if (( ! _prae_hit )); then
      _prae_path+=("$_prae_dir")
      continue
    fi
    _prae_dir=${_prae_dir:A}
    _prae_key=${_prae_dir//\%/%25}
    _prae_key=${_prae_key//\//%2f}
    _prae_farm="$_prae_root/$_prae_key"
    if [[ ! -e "${_prae_farm:A}.stamp" || $_prae_dir -nt "${_prae_farm:A}.stamp" ]]; then
      _prae_tmp=$(command /usr/bin/mktemp -d "$_prae_root/.build.XXXXXXXXXX") || return
      # Stamp first so a directory change during enumeration triggers another build.
      command /usr/bin/touch -- "$_prae_tmp.stamp" || return
      for _prae_entry in "$_prae_dir"/*(DN); do
        _prae_name=${_prae_entry:t}
        (( ${_prae_deny[(Ie)$_prae_name]} )) && continue
        command /bin/ln -s -- "$_prae_entry" "$_prae_tmp/$_prae_name" || return
      done
      # Publish a symlink to an immutable generation with one rename. Readers
      # keep seeing a complete farm, including during simultaneous first shells.
      _prae_link="$_prae_tmp.link"
      command /bin/ln -s -- "$_prae_tmp" "$_prae_link" || return
      if [[ $OSTYPE == darwin* ]]; then
        command /bin/mv -fh -- "$_prae_link" "$_prae_farm" || return
      else
        command /bin/mv -fT -- "$_prae_link" "$_prae_farm" || return
      fi
    fi
    _prae_path+=("$_prae_farm")
  done
  path=("${_prae_path[@]}")
  [[ ! -x "$ZDOTDIR/bin/git" ]] || path=("$ZDOTDIR/bin" "${path[@]}")
}
typeset -U path
export PATH
unset _prae_deny
"#;

pub fn valid_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
}

pub fn files(exclude: &[String]) -> Vec<(String, String)> {
    let mut names = exclude.to_vec();
    names.sort();
    names.dedup();
    let mut files = vec![
        (
            "claude-env.zsh".into(),
            "source \"$ZDOTDIR/path-filter.zsh\"\n".into(),
        ),
        (
            "path-filter.zsh".into(),
            format!("typeset -a _prae_deny=({})\n{BODY}", names.join(" ")),
        ),
    ];
    for rc in ["zshenv", "zprofile", "zshrc", "zlogin"] {
        files.push((format!(".{rc}"), format!("export ZDOTDIR=\"$HOME\"\n[[ ! -r \"$HOME/.{rc}\" ]] || source \"$HOME/.{rc}\"\nexport ZDOTDIR=\"${{${{(%):-%x}}:A:h}}\"\nsource \"$ZDOTDIR/path-filter.zsh\"\n")));
    }
    files
}

/// A set gets its own directory so a new plan never removes a running
/// seat's exclusions or inherits stale commands from an older plan.
pub fn filter_dir(scope_root: &str, exclude: &[String]) -> String {
    if cfg!(windows) {
        let key = super::util::sha256_hex(exclude.join("\n").as_bytes());
        join(&[scope_root, "path-filter", &key])
    } else {
        join(&[scope_root, "zdotdir"])
    }
}

fn write_standins(dir: &str, exclude: &[String]) -> Result<(), Fwd> {
    for name in exclude {
        if !valid_name(name) || name.ends_with('.') {
            return Err(fwd_at(
                crate::reason!("path_filter_mkdir"),
                format!("Invalid Windows command name {name}"),
            ));
        }
        let message = format!("{name} is unavailable to this seat. Use prae.");
        let batch = format!("@echo {message} 1>&2\r\n@exit /b 127\r\n");
        let shell = format!("#!/bin/sh\necho '{message}' >&2\nexit 127\n");
        for (file, text) in [(format!("{name}.cmd"), batch), (name.clone(), shell)] {
            let path = join(&[dir, &file]);
            if fs::read_to_string(&path).ok().as_ref() != Some(&text) {
                atomic_write(&path, &text)?;
            }
        }
    }
    Ok(())
}

/// Every Claude and Codex seat on macOS gets the git guard; elsewhere the
/// files are needed only to hide commands.
pub fn needed(plan: &Plan) -> bool {
    !path_exclude(&plan.closure).is_empty()
        || cfg!(target_os = "macos") && !matches!(plan.launch, Launch::Antigravity { .. })
}

#[cfg(target_os = "macos")]
fn write_git_guard(zdotdir: &str) -> Result<(), Fwd> {
    use std::os::unix::fs::PermissionsExt;
    let path = join(&[zdotdir, "bin", "git"]);
    let current = fs::read_to_string(&path).is_ok_and(|text| text == GIT_GUARD)
        && fs::metadata(&path).is_ok_and(|m| m.permissions().mode() & 0o111 != 0);
    if !current {
        atomic_write(&path, GIT_GUARD)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755))
            .map_err(|e| fwd_at(crate::reason!("path_filter_mkdir"), e.to_string()))?;
    }
    Ok(())
}

/// Preview plans the same path without touching the zdotdir or its farms.
pub fn prepare(plan: &Plan, scope_root: &str, exclude: &[String]) -> Result<(), Fwd> {
    if !needed(plan) || plan.runtime_home_read_only {
        return Ok(());
    }
    let zdotdir = filter_dir(scope_root, exclude);
    if cfg!(windows) {
        return write_standins(&zdotdir, exclude);
    }
    fs::create_dir_all(&zdotdir).map_err(|_| fwd(crate::reason!("path_filter_mkdir")))?;
    reset_farm(&Path::new(&zdotdir).join("farm"))
        .map_err(|e| fwd_at(crate::reason!("path_filter_reset"), e.to_string()))?;
    #[cfg(target_os = "macos")]
    write_git_guard(&zdotdir)?;
    for (name, content) in files(exclude) {
        atomic_write(&join(&[&zdotdir, &name]), &content)?;
    }
    Ok(())
}

fn reset_farm(farm: &Path) -> io::Result<()> {
    match fs::symlink_metadata(farm) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return unlink_if_present(farm),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    }
    let entries = fs::read_dir(farm)?.collect::<io::Result<Vec<_>>>()?;
    // Keep the published paths usable. Missing stamps make the next shell rebuild.
    for entry in &entries {
        if entry.file_name().as_encoded_bytes().ends_with(b".stamp") {
            unlink_if_present(&entry.path())?;
        }
    }
    let _ = prune_farm(farm, &entries);
    Ok(())
}

fn unlink_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn prune_farm(farm: &Path, entries: &[fs::DirEntry]) -> io::Result<()> {
    let cutoff = SystemTime::now() - Duration::from_secs(60 * 60);
    let mut targets = HashSet::new();
    for entry in entries {
        let name = entry.file_name();
        let name = name.as_encoded_bytes();
        if name.ends_with(b".stamp") || (name.starts_with(b".build.") && name.ends_with(b".link")) {
            continue;
        }
        match entry.file_type() {
            Ok(kind) if kind.is_symlink() => {}
            Ok(_) => continue,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        }
        match entry.path().canonicalize() {
            Ok(path) => {
                targets.insert(path);
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    let farm = farm.canonicalize()?;
    for entry in entries {
        let name = entry.file_name();
        if !name.as_encoded_bytes().starts_with(b".build.") {
            continue;
        }
        let generation = farm.join(name);
        if targets.contains(&generation) {
            continue;
        }
        let Ok(metadata) = generation.symlink_metadata() else {
            continue;
        };
        if metadata.is_dir()
            && metadata.modified().is_ok_and(|mtime| mtime < cutoff)
            && fs::remove_dir_all(&generation).is_ok()
        {
            for suffix in [".stamp", ".link"] {
                let mut sibling = generation.clone();
                sibling.as_mut_os_string().push(suffix);
                let _ = unlink_if_present(&sibling);
            }
        }
    }
    Ok(())
}
