// Lexical path.win32 operations. A root-relative path is absolute even
// without a device, and a drive-qualified path may still be relative.
const SEP: [char; 2] = ['/', '\\'];

fn drive(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

// Device, absolute flag and byte offset of the unrooted tail.
fn root(s: &str) -> (String, bool, usize) {
    if drive(s) {
        let abs = s[2..].starts_with(SEP);
        return (s[..2].into(), abs, 2 + usize::from(abs));
    }
    if !s.starts_with(SEP) {
        return (String::new(), false, 0);
    }
    if s[1..].starts_with(SEP) {
        let after = &s[2..];
        if let Some(i) = after.find(SEP).filter(|i| *i > 0) {
            let rest = after[i..].trim_start_matches(SEP);
            let share = &rest[..rest.find(SEP).unwrap_or(rest.len())];
            if !share.is_empty() {
                return (
                    format!("\\\\{}\\{}", &after[..i], share),
                    true,
                    s.len() - rest.len() + share.len(),
                );
            }
        }
    }
    (String::new(), true, 1)
}

pub fn is_absolute(s: &str) -> bool {
    root(s).1
}
fn build(device: &str, absolute: bool, tail: &str) -> String {
    let mut names = Vec::new();
    for part in tail.split(SEP) {
        match part {
            "" | "." => (),
            ".." if names.last().is_some_and(|v| *v != "..") => {
                names.pop();
            }
            ".." if absolute => (),
            _ => names.push(part),
        }
    }
    let mut out = device.to_owned();
    if absolute {
        out.push('\\')
    } else if names.is_empty() {
        out.push('.')
    }
    out.push_str(&names.join("\\"));
    out
}
pub fn normalize(s: &str) -> String {
    let (device, abs, n) = root(s);
    let mut out = build(&device, abs, &s[n..]);
    if !abs
        && device.is_empty()
        && (drive(&out) || s.ends_with(':') || s.contains(":/") || s.contains(":\\"))
    {
        out.insert_str(0, ".\\");
    }
    if device.starts_with("\\\\?\\")
        && out.len() == device.len() + 1
        && !s.ends_with(SEP)
        && n < s.len()
    {
        out.pop();
    }
    if s.ends_with(SEP) && !out.ends_with('\\') {
        out.push('\\')
    }
    out
}
pub fn join(parts: &[&str]) -> String {
    let parts: Vec<_> = parts.iter().copied().filter(|s| !s.is_empty()).collect();
    let Some(first) = parts.first() else {
        return ".".into();
    };
    let joined = parts.join("\\");
    // Only an explicit double separator in the first component can form UNC.
    let leading = first.len() - first.trim_start_matches(SEP).len();
    if leading > 0 && !(leading == 2 && first.len() > 2) {
        normalize(&format!("\\{}", joined.trim_start_matches(SEP)))
    } else {
        normalize(&joined)
    }
}
pub fn resolve(parts: &[&str]) -> String {
    let mut device = String::new();
    let mut absolute = false;
    let mut tails = vec![];
    let cwd = std::env::current_dir().unwrap_or_default();
    let cwd = cwd.to_string_lossy();
    for s in parts.iter().rev().copied().chain([cwd.as_ref()]) {
        let (d, abs, n) = root(s);
        if !d.is_empty() {
            if !device.is_empty() && !device.eq_ignore_ascii_case(&d) {
                continue;
            }
            device = d;
        }
        if !absolute {
            tails.push(&s[n..]);
            absolute = abs;
        }
        if absolute && !device.is_empty() {
            break;
        }
    }
    if !absolute && !device.is_empty() {
        let base = std::path::absolute(format!("{device}.")).unwrap_or_default();
        let base = base.to_string_lossy();
        tails.reverse();
        return build(
            &device,
            true,
            &format!("{}\\{}", &base[root(&base).2..], tails.join("\\")),
        );
    }
    tails.reverse();
    build(&device, absolute, &tails.join("\\"))
}
pub fn relative(from: &str, to: &str) -> String {
    let a = resolve(&[from]);
    let b = resolve(&[to]);
    let a: Vec<_> = a.trim_matches(SEP).split(SEP).collect();
    let dest: Vec<_> = b.trim_matches(SEP).split(SEP).collect();
    let common = a
        .iter()
        .zip(&dest)
        .take_while(|(a, b)| a.to_lowercase() == b.to_lowercase())
        .count();
    if common == 0 {
        return b;
    }
    let mut out = vec![".."; a.len() - common];
    out.extend_from_slice(&dest[common..]);
    out.join("\\")
}
pub fn basename(path: &str) -> String {
    let s = if drive(path) { &path[2..] } else { path };
    s.trim_end_matches(SEP)
        .rsplit(SEP)
        .next()
        .unwrap_or_default()
        .into()
}
pub fn dirname(path: &str) -> String {
    let (dev, _, mut n) = root(path);
    if dev.starts_with("\\\\") && n < path.len() {
        n += 1
    }
    if let Some(i) = path[n..].trim_end_matches(SEP).rfind(SEP) {
        return path[..n + i].into();
    }
    if n == 0 { ".".into() } else { path[..n].into() }
}
