//! A managed directory of the Codex home (`skills`, `prompts`, `space-hooks`):
//! an ordinary directory, updated in place under the home's lock. Seats of one
//! agent and project share the home, so Codex may be reading while a compile
//! writes. Only what differs from the template is touched, and every new file
//! or subtree is completed in a work directory beside it and renamed in, so a
//! reader finds each entry whole, old or new.
#[cfg(windows)]
use crate::compile::fs_tree::symlink;
use crate::compile::fs_tree::{copy_dir, copy_file, executable, io_fwd, mkdirp, rm_rf};
use crate::compile::util::random_uuid;
use crate::compile::{Fwd, fs_tree};
use crate::reads::jspath::{exists, join};
use std::fs;
use std::io;
#[cfg(unix)]
use std::os::unix::fs::symlink;

/// Beside the managed directories, so a rename out of it stays on one volume.
const WORK_DIR: &str = ".asp-sync";
/// Codex installs its own skills here when it starts.
const CODEX_SYSTEM_SKILLS: &str = ".system";

/// Make `home/rel` match `template/rel`. A template without it empties it.
pub(super) fn sync(template: &str, home: &str, rel: &str) -> Result<(), Fwd> {
    let (src, dest) = (join(&[template, rel]), join(&[home, rel]));
    if !exists(&src) && fs::symlink_metadata(&dest).is_err() {
        return Ok(());
    }
    let work = Work(join(&[home, WORK_DIR]));
    // Left by a compile that died; the names inside are unique either way.
    let _ = rm_rf(&work.0);
    mkdirp(&work.0)?;
    let result = work.adopt(&dest).and_then(|()| {
        let keep = (rel == "skills").then_some(CODEX_SYSTEM_SKILLS);
        work.mirror(&src, &dest, keep)
    });
    let _ = rm_rf(&work.0);
    result
}

struct Work(String);

impl Work {
    fn slot(&self) -> Result<String, Fwd> {
        Ok(join(&[&self.0, &random_uuid()?]))
    }

    /// Move `path` out of the home; it is deleted with the work directory.
    fn retire(&self, path: &str) -> Result<(), Fwd> {
        rename(path, &self.slot()?).map_err(io_fwd)
    }

    /// Older homes link `dest` to a versioned copy. Put an ordinary directory
    /// with the same content there; the copy stays for seats that name it.
    fn adopt(&self, dest: &str) -> Result<(), Fwd> {
        if fs::symlink_metadata(dest).is_ok_and(|m| m.is_dir()) {
            return Ok(());
        }
        let next = self.slot()?;
        mkdirp(&next)?;
        if fs_tree::is_dir_follow(dest) {
            copy_dir(dest, &next, false)?;
        }
        if fs::symlink_metadata(dest).is_ok() {
            self.retire(dest)?;
        }
        rename(&next, dest).map_err(io_fwd)
    }

    fn mirror(&self, src: &str, dest: &str, keep: Option<&str>) -> Result<(), Fwd> {
        let wanted = if exists(src) { names(src)? } else { vec![] };
        // Removals go first: on a case-insensitive volume a skill renamed only
        // in case is one entry under both names.
        for name in names(dest)? {
            if !wanted.contains(&name) && Some(name.as_str()) != keep {
                self.retire(&join(&[dest, &name]))?;
            }
        }
        for name in wanted {
            let (from, to) = (join(&[src, &name]), join(&[dest, &name]));
            let new = fs::symlink_metadata(&from).map_err(io_fwd)?;
            let old = fs::symlink_metadata(&to).ok();
            if let Some(old) = &old {
                if new.is_dir() && old.is_dir() {
                    self.mirror(&from, &to, None)?;
                    continue;
                }
                if same_leaf(&from, &new, &to, old).map_err(io_fwd)? {
                    continue;
                }
            }
            let next = self.slot()?;
            if new.is_dir() {
                copy_dir(&from, &next, false)?;
            } else if new.is_symlink() {
                symlink(fs::read_link(&from).map_err(io_fwd)?, &next).map_err(io_fwd)?;
            } else {
                copy_file(&from, &next)?;
            }
            // A rename replaces a file or link, but never swaps one for a directory.
            if old.is_some_and(|old| old.is_dir() || new.is_dir()) {
                self.retire(&to)?;
            }
            rename(&next, &to).map_err(io_fwd)?;
        }
        Ok(())
    }
}

/// The entries `copy_dir` copies.
fn names(dir: &str) -> Result<Vec<String>, Fwd> {
    let mut out = vec![];
    for entry in fs::read_dir(dir).map_err(io_fwd)? {
        let entry = entry.map_err(io_fwd)?;
        let kind = entry.file_type().map_err(io_fwd)?;
        if kind.is_dir() || kind.is_file() || kind.is_symlink() {
            out.push(entry.file_name().to_string_lossy().into_owned());
        }
    }
    Ok(out)
}

/// Whether two entries are the same link, or files with the same bytes that
/// are both executable or both not.
fn same_leaf(a: &str, am: &fs::Metadata, b: &str, bm: &fs::Metadata) -> io::Result<bool> {
    if am.is_symlink() && bm.is_symlink() {
        return Ok(fs::read_link(a)? == fs::read_link(b)?);
    }
    Ok(am.is_file()
        && bm.is_file()
        && am.len() == bm.len()
        && executable(am) == executable(bm)
        && fs::read(a)? == fs::read(b)?)
}

#[cfg(unix)]
fn rename(from: &str, to: &str) -> io::Result<()> {
    fs::rename(from, to)
}

/// Windows refuses a rename while another process has the entry, or a file
/// under it, open. Codex holds a skill file only while it reads it, so wait.
#[cfg(windows)]
fn rename(from: &str, to: &str) -> io::Result<()> {
    const ERROR_SHARING_VIOLATION: i32 = 32;
    let mut tries = 0;
    loop {
        match fs::rename(from, to) {
            Err(e)
                if tries < 100
                    && (e.kind() == io::ErrorKind::PermissionDenied
                        || e.raw_os_error() == Some(ERROR_SHARING_VIOLATION)) =>
            {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            done => return done,
        }
    }
}

#[cfg(test)]
#[path = "managed_dir_tests.rs"]
mod tests;
