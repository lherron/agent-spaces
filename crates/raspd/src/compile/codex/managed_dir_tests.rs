//! Seats of one agent and project share a home, so one seat's compile updates
//! these directories while another seat's Codex reads them.
use super::sync;
use crate::compile::fs_tree::{mkdirp, rm_rf, write};
use crate::reads::jspath::join;
use std::fs;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};

struct Scratch(String);
impl Scratch {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "raspd-managed-dir-{}",
            crate::compile::util::random_uuid().ok().expect("uuid")
        ));
        let dir = dir.to_string_lossy().into_owned();
        ok(mkdirp(&dir));
        Self(dir)
    }
    fn at(&self, rel: &str) -> String {
        join(&[&self.0, rel])
    }
    fn write(&self, rel: &str, content: &str) {
        let path = self.at(rel);
        fs::create_dir_all(std::path::Path::new(&path).parent().expect("parent")).expect("mkdir");
        ok(write(&path, content));
    }
    fn read(&self, rel: &str) -> String {
        fs::read_to_string(self.at(rel)).unwrap_or_else(|e| panic!("{rel}: {e}"))
    }
    fn sync(&self, template: &str) {
        ok(sync(&self.at(template), &self.at("home"), "skills"));
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = rm_rf(&self.0);
    }
}
fn ok<T>(result: Result<T, crate::compile::Fwd>) -> T {
    result.unwrap_or_else(|_| panic!("managed directory operation failed"))
}

/// A skill body long enough to be caught half written; its last line repeats its first.
fn body(skill: usize, version: &str) -> String {
    let line = format!("{skill} {version}\n");
    format!("{line}{}{line}", "x".repeat(64 * 1024) + "\n")
}

#[test]
fn readers_see_every_shared_skill_whole_while_the_home_is_synced() {
    let s = Scratch::new();
    for (template, version) in [("a", "one"), ("b", "two"), ("c", "one")] {
        for skill in 0..12 {
            s.write(
                &format!("{template}/skills/s{skill}/SKILL.md"),
                &body(skill, version),
            );
            s.write(
                &format!("{template}/skills/s{skill}/references/more.md"),
                version,
            );
        }
        s.write(
            &format!("{template}/skills/only-{template}/SKILL.md"),
            &body(99, version),
        );
    }
    s.sync("a");
    let (lock, done) = (Mutex::new(()), AtomicBool::new(false));
    let (reads, faults) = (AtomicUsize::new(0), Mutex::new(Vec::<String>::new()));
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                while !done.load(SeqCst) {
                    let fault = |m: String| faults.lock().expect("faults").push(m);
                    match fs::read_dir(s.at("home/skills")) {
                        Ok(entries) => {
                            let n = entries
                                .flatten()
                                .filter(|e| e.file_name().to_string_lossy().starts_with('s'))
                                .count();
                            if n != 12 {
                                fault(format!("listed {n} of 12 shared skills"));
                            }
                        }
                        Err(e) => fault(format!("skills: {e}")),
                    }
                    for skill in 0..12 {
                        match fs::read_to_string(s.at(&format!("home/skills/s{skill}/SKILL.md"))) {
                            Ok(t) if t == body(skill, "one") || t == body(skill, "two") => {}
                            Ok(t) => fault(format!("s{skill}: partial, {} bytes", t.len())),
                            Err(e) => fault(format!("s{skill}: {e}")),
                        }
                        reads.fetch_add(1, SeqCst);
                    }
                }
            });
        }
        let writers: Vec<_> = (0..3)
            .map(|w| {
                let (s, lock) = (&s, &lock);
                scope.spawn(move || {
                    for i in 0..20 {
                        let _held = lock.lock().expect("lock");
                        s.sync(["a", "b", "c"][(w + i) % 3]);
                    }
                })
            })
            .collect();
        let finished: Vec<_> = writers.into_iter().map(|w| w.join()).collect();
        done.store(true, SeqCst);
        for w in finished {
            w.expect("writer");
        }
    });
    let faults = faults.into_inner().expect("faults");
    assert!(reads.load(SeqCst) > 0);
    assert!(
        faults.is_empty(),
        "{} faults, first: {:?}",
        faults.len(),
        &faults[..faults.len().min(5)]
    );
}

#[test]
fn a_sync_writes_only_what_differs_and_leaves_codex_system_skills() {
    let s = Scratch::new();
    s.write("a/skills/same/SKILL.md", "same");
    s.write("a/skills/edited/SKILL.md", "old");
    s.write("a/skills/gone/SKILL.md", "gone");
    s.write("b/skills/same/SKILL.md", "same");
    s.write("b/skills/edited/SKILL.md", "new");
    s.write("b/skills/added/scripts/run.sh", "run");
    s.sync("a");
    s.write("home/skills/.system/imagegen/SKILL.md", "codex's own");
    let modified = || {
        let meta = fs::metadata(s.at("home/skills/same/SKILL.md")).expect("same");
        #[cfg(unix)]
        return std::os::unix::fs::MetadataExt::ino(&meta);
        #[cfg(windows)]
        return std::os::windows::fs::MetadataExt::creation_time(&meta);
    };
    let before = modified();
    s.sync("b");
    assert_eq!(before, modified(), "an unchanged file was rewritten");
    assert_eq!(s.read("home/skills/edited/SKILL.md"), "new");
    assert_eq!(s.read("home/skills/added/scripts/run.sh"), "run");
    assert_eq!(
        s.read("home/skills/.system/imagegen/SKILL.md"),
        "codex's own"
    );
    assert!(fs::symlink_metadata(s.at("home/skills/gone")).is_err());
    let left: Vec<_> = fs::read_dir(s.at("home"))
        .expect("home")
        .flatten()
        .map(|e| e.file_name())
        .collect();
    assert_eq!(left, ["skills"], "work files were left in the home");
}

/// Homes written before 2026-12-25 link the directory to a versioned copy,
/// which a running or resumed seat may still name.
#[test]
fn a_linked_directory_becomes_an_ordinary_one_and_its_old_copy_stays() {
    let s = Scratch::new();
    let version = "home/.asp-managed-directory-versions/skills/0123abcd";
    s.write(&format!("{version}/kept/SKILL.md"), "kept");
    s.write(&format!("{version}/gone/SKILL.md"), "gone");
    s.write(
        &format!("{version}/.system/imagegen/SKILL.md"),
        "codex's own",
    );
    #[cfg(unix)]
    std::os::unix::fs::symlink(s.at(version), s.at("home/skills")).expect("link");
    #[cfg(windows)]
    {
        let native = |p: String| p.replace('/', "\\");
        let made = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &native(s.at("home/skills")),
                &native(s.at(version)),
            ])
            .status()
            .expect("mklink");
        assert!(made.success());
    }
    s.write("a/skills/kept/SKILL.md", "kept, edited");
    s.sync("a");
    assert!(
        fs::symlink_metadata(s.at("home/skills"))
            .expect("skills")
            .is_dir()
    );
    assert_eq!(s.read("home/skills/kept/SKILL.md"), "kept, edited");
    assert_eq!(
        s.read("home/skills/.system/imagegen/SKILL.md"),
        "codex's own"
    );
    assert!(fs::symlink_metadata(s.at("home/skills/gone")).is_err());
    assert_eq!(s.read(&format!("{version}/kept/SKILL.md")), "kept");
    assert_eq!(s.read(&format!("{version}/gone/SKILL.md")), "gone");
}

/// The old copies are being deleted, so a home not synced since may link to nothing.
#[cfg(unix)]
#[test]
fn a_link_to_a_deleted_copy_becomes_an_ordinary_directory() {
    let s = Scratch::new();
    ok(mkdirp(&s.at("home")));
    std::os::unix::fs::symlink(s.at("home/deleted"), s.at("home/skills")).expect("link");
    s.write("a/skills/one/SKILL.md", "one");
    s.sync("a");
    assert!(
        fs::symlink_metadata(s.at("home/skills"))
            .expect("skills")
            .is_dir()
    );
    assert_eq!(s.read("home/skills/one/SKILL.md"), "one");
}
