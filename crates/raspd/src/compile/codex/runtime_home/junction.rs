//! Publish a complete NTFS directory version. Rename only for first publication.
//! A single reparse-point update switches an existing junction without removing it.
use std::{
    fs, io,
    os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
    path::Path,
};
use windows_sys::Win32::{
    Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT},
    System::{
        IO::DeviceIoControl, Ioctl::FSCTL_SET_REPARSE_POINT,
        SystemServices::IO_REPARSE_TAG_MOUNT_POINT,
    },
};

pub(super) fn publish(dest: &str, pending: &str, target: &str) -> io::Result<()> {
    match fs::symlink_metadata(dest) {
        Ok(meta) => {
            if !meta.file_type().is_symlink() {
                return Err(io::Error::other(
                    "refusing to replace a live Codex directory",
                ));
            }
            if fs::read_link(dest)? == Path::new(target) {
                return Ok(());
            }
            point_at(dest, target)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            fs::create_dir(pending)?;
            point_at(pending, target)?;
            fs::rename(pending, dest)
        }
        Err(e) => Err(e),
    }
}

fn point_at(link: &str, target: &str) -> io::Result<()> {
    let target = crate::reads::jspath::realpath(target)?;
    let name: Vec<_> = target.as_os_str().encode_wide().collect();
    if name.get(1) != Some(&(b':' as u16)) || name.len() > 4088 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected local drive junction target",
        ));
    }
    // REPARSE_DATA_BUFFER for IO_REPARSE_TAG_MOUNT_POINT. Offsets are bytes
    // into PathBuffer. Each counted UTF-16 name is followed by a separate NUL.
    let substitute: Vec<_> = r"\??\".encode_utf16().chain(name.iter().copied()).collect();
    let sub = (substitute.len() * 2) as u16;
    let print = (name.len() * 2) as u16;
    let mut data = IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes().to_vec();
    for word in [12 + sub + print, 0, 0, sub, sub + 2, print]
        .into_iter()
        .chain(substitute)
        .chain([0])
        .chain(name)
        .chain([0])
    {
        data.extend_from_slice(&word.to_le_bytes());
    }
    let handle = fs::OpenOptions::new()
        .write(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(link)?;
    let mut returned = 0;
    // SAFETY: synchronous call with a live directory handle and counted input,
    // no output buffer and a writable byte count.
    let result = unsafe {
        DeviceIoControl(
            handle.as_raw_handle(),
            FSCTL_SET_REPARSE_POINT,
            data.as_ptr().cast(),
            data.len() as u32,
            std::ptr::null_mut(),
            0,
            &mut returned,
            std::ptr::null_mut(),
        )
    };
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
