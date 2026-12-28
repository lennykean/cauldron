//! Process 1 of the container in which run.mjs starts a program. The kernel only gives process 1 the
//! signals that it has a handler for, so Ctrl-C would not end the program if it were process 1 itself.
//!
//! It waits until its input ends. If it has a folder as its argument, it then writes all files in there
//! to its output: a line with the kind, the permissions, the length of the path and that of the contents,
//! and then the path and the contents.
use std::ffi::OsString;
use std::io::{self, BufWriter, Write};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::{env, fs};

fn main() -> io::Result<()> {
    io::copy(&mut io::stdin(), &mut io::sink())?;
    let folder: Option<OsString> = env::args_os().nth(1);
    let mut output = BufWriter::new(io::stdout().lock());
    if let Some(folder) = folder {
        list(Path::new(&folder), &mut output)?;
    }
    output.flush()
}

fn list(folder: &Path, output: &mut impl Write) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let path = entry?.path();
        let info = path.symlink_metadata()?;
        let kind = info.file_type();
        let (name, content) = if kind.is_dir() {
            ("folder", Vec::new())
        } else if kind.is_symlink() {
            ("symlink", fs::read_link(&path)?.into_os_string().into_vec())
        } else if kind.is_file() {
            ("file", fs::read(&path)?)
        } else {
            continue;
        };
        let text = path.as_os_str().as_bytes();
        let mode = info.permissions().mode() & 0o777;
        writeln!(output, "{name} {mode} {} {}", text.len(), content.len())?;
        output.write_all(text)?;
        output.write_all(&content)?;
        if kind.is_dir() {
            list(&path, output)?;
        }
    }
    Ok(())
}
