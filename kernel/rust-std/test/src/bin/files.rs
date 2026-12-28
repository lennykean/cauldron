//! Files and folders below /t, which has to be empty.

use std::ffi::OsStr;
use std::fmt::Debug;
use std::fs::{self, DirBuilder, File, FileTimes, OpenOptions, Permissions};
use std::io::{
    self, BufRead, BufReader, BufWriter, ErrorKind, IoSlice, IoSliceMut, Read, Seek, SeekFrom, Write,
};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{
    self as unix, DirBuilderExt, FileExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt,
};
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

/// Shows a result, and all that an error says about itself.
fn show<T: Debug>(what: &str, result: io::Result<T>) {
    match result {
        Ok(value) => println!("{what}: {value:?}"),
        Err(error) => println!("{what}: {error} | {:?} | {:?}", error.kind(), error.raw_os_error()),
    }
}

fn names(path: &str) -> io::Result<Vec<(String, String)>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        names.push((entry.file_name().to_string_lossy().into_owned(), format!("{:?}", entry.file_type()?)));
        assert_eq!(entry.path(), Path::new(path).join(entry.file_name()));
        assert_eq!(entry.metadata()?.file_type(), entry.file_type()?);
        assert_eq!(entry.metadata()?.ino(), unix::DirEntryExt::ino(&entry));
    }
    names.sort();
    Ok(names)
}

fn simple() {
    println!("[simple]");
    show("write", fs::write("/t/a", "first\nsecond\nthird"));
    show("read", fs::read_to_string("/t/a"));
    show("read a folder", fs::read("/t"));
    show("missing", fs::read("/t/missing"));
    show("missing folder", File::create("/t/missing/file"));
    show("file as a folder", File::open("/t/a/b"));
    show("a nul", File::open("/t/a\0b"));
    show("long name", File::create(format!("/t/{}", "x".repeat(256))));
    fs::write("/t/binary", [0xff, 0xfe, 0]).unwrap();
    show("not UTF-8", fs::read_to_string("/t/binary"));
    show("lines", BufReader::new(File::open("/t/a").unwrap()).lines().collect::<Result<Vec<_>, _>>());
    show("exists", fs::exists("/t/a"));
    show("exists not", fs::exists("/t/none"));
    show("remove", fs::remove_file("/t/binary"));
    show("remove again", fs::remove_file("/t/binary"));
    show("remove a folder as a file", fs::remove_file("/t"));
}

fn options() {
    println!("[options]");
    show("create new", File::options().write(true).create_new(true).open("/t/a"));
    show(
        "append",
        OpenOptions::new().append(true).open("/t/a").and_then(|mut file| file.write_all(b" fourth")),
    );
    show("contents", fs::read("/t/a").map(|bytes| bytes.len()));
    show("nothing asked", OpenOptions::new().open("/t/a"));
    show("write to a reader", File::open("/t/a").and_then(|mut file| file.write(b"x")));
    show(
        "read from a writer",
        OpenOptions::new().write(true).open("/t/a").and_then(|mut file| file.read(&mut [0; 4])),
    );
    show(
        "mode",
        File::options()
            .write(true)
            .create(true)
            .mode(0o640)
            .open("/t/mode")
            .and_then(|file| Ok(format!("{:o}", file.metadata()?.mode()))),
    );
    show("no link", File::options().read(true).custom_flags(libc::O_NOFOLLOW).open("/t/a").map(|_| ()));
    show("a folder", File::options().read(true).custom_flags(libc::O_DIRECTORY).open("/t/a"));
    fs::remove_file("/t/mode").unwrap();
}

fn positions() {
    println!("[positions]");
    let mut file =
        File::options().read(true).write(true).create(true).truncate(true).open("/t/positions").unwrap();
    show("write", file.write(b"0123456789"));
    show("start", file.seek(SeekFrom::Start(3)));
    show("current", file.seek(SeekFrom::Current(2)));
    show("before the start", file.seek(SeekFrom::Current(-20)));
    show("end", file.seek(SeekFrom::End(-1)));
    show("position", file.stream_position());
    show("read_at", {
        let mut bytes = [0; 4];
        file.read_at(&mut bytes, 2).map(|count| (count, bytes))
    });
    show("write_at", file.write_at(b"xy", 20));
    show("read_exact_at", file.read_exact_at(&mut [0; 30], 0));
    show("length", file.metadata().map(|metadata| metadata.len()));
    show("rewind", file.rewind());
    let mut all = Vec::new();
    show("read", file.read_to_end(&mut all));
    println!("{all:?}");
    show("shorter", file.set_len(5));
    show("longer", file.set_len(1 << 20));
    show("length", file.metadata().map(|metadata| (metadata.len(), metadata.size())));
    show("far away", file.seek(SeekFrom::Start(1 << 40)));
    show("nothing there", file.read(&mut [0; 4]));
    show("sync", file.sync_all().and(file.sync_data()));
    show(
        "vectors",
        file.rewind().and_then(|()| {
            file.write_vectored(&[IoSlice::new(b"ab"), IoSlice::new(b""), IoSlice::new(b"cde")])
        }),
    );
    let (mut first, mut second) = ([0; 1], [0; 3]);
    file.rewind().unwrap();
    // A system may fill fewer buffers than it could, and wosix does.
    let mut buffers = &mut [IoSliceMut::new(&mut first), IoSliceMut::new(&mut second)][..];
    while !buffers.is_empty() {
        let count = file.read_vectored(buffers).unwrap();
        IoSliceMut::advance_slices(&mut buffers, count);
    }
    println!("{first:?} {second:?}");
    let mut other = file.try_clone().unwrap();
    show("shared position", other.stream_position());
    drop(file);
    show("still open", other.read(&mut [0; 1]));
    fs::remove_file("/t/positions").unwrap();
    show("removed, still open", other.metadata().map(|metadata| metadata.nlink()));
}

fn metadata() {
    println!("[metadata]");
    let about = |path: &str| {
        let data = fs::symlink_metadata(path)?;
        Ok(format!(
            "{:?} {:o} owner {} {} links {} length {}",
            data.file_type(),
            data.mode(),
            data.uid(),
            data.gid(),
            data.nlink(),
            if data.is_dir() { 0 } else { data.len() },
        ))
    };
    fs::write("/t/m", "12345").unwrap();
    show("file", about("/t/m"));
    show("chmod", fs::set_permissions("/t/m", Permissions::from_mode(0o4751)));
    show("file", about("/t/m"));
    show("readonly", fs::metadata("/t/m").map(|data| data.permissions().readonly()));
    let mut permissions = fs::metadata("/t/m").unwrap().permissions();
    permissions.set_readonly(true);
    show("set readonly", fs::set_permissions("/t/m", permissions));
    show("file", about("/t/m"));
    show("chown", unix::chown("/t/m", Some(1000), None));
    show("chown", unix::chown("/t/m", None, Some(50)));
    show("file", about("/t/m"));
    show("hard link", fs::hard_link("/t/m", "/t/m2"));
    show("file", about("/t/m2"));
    show("same file", fs::metadata("/t/m").and_then(|one| Ok(one.ino() == fs::metadata("/t/m2")?.ino())));
    show("symlink", unix::symlink("m", "/t/link"));
    show("symlink again", unix::symlink("m", "/t/link"));
    show("link", about("/t/link"));
    show("read_link", fs::read_link("/t/link"));
    show("read_link of a file", fs::read_link("/t/m"));
    show("canonicalize", fs::canonicalize("/t/../t/./link"));
    show("lchown", unix::lchown("/t/link", Some(7), Some(8)));
    show("link", about("/t/link"));
    unix::symlink("loop", "/t/loop").unwrap();
    show("loop", fs::metadata("/t/loop"));
    show("folder", about("/t"));
    show("device", about("/dev/null"));
    show(
        "device type",
        fs::metadata("/dev/null").map(|data| (data.file_type().is_char_device(), data.rdev())),
    );
    let time = |seconds| UNIX_EPOCH + Duration::new(seconds, 123_456_789);
    let file = File::options().write(true).open("/t/m").unwrap();
    show(
        "set times",
        file.set_times(FileTimes::new().set_accessed(time(1_000_000_000)).set_modified(time(5_000_000_000))),
    );
    let data = fs::metadata("/t/m").unwrap();
    println!(
        "{:?} {:?}",
        data.accessed().unwrap() == time(1_000_000_000),
        data.modified().unwrap() == time(5_000_000_000)
    );
    println!("{} {} {} {}", data.atime(), data.atime_nsec(), data.mtime(), data.mtime_nsec());
    println!("changed since: {}", data.ctime() > 1_700_000_000);
    println!("{} {}", data.blocks(), data.blksize());
    for name in ["m", "m2", "link", "loop"] {
        fs::remove_file(format!("/t/{name}")).unwrap();
    }
}

fn folders() {
    println!("[folders]");
    show("create", fs::create_dir("/t/d"));
    show("create again", fs::create_dir("/t/d"));
    show("no parent", fs::create_dir("/t/x/y"));
    show("all", fs::create_dir_all("/t/d/e/f/g"));
    show("all again", fs::create_dir_all("/t/d/e/f/g"));
    show("a file in the way", fs::create_dir_all("/t/a/b"));
    show(
        "mode",
        DirBuilder::new()
            .mode(0o711)
            .create("/t/d/mode")
            .and_then(|()| Ok(format!("{:o}", fs::metadata("/t/d/mode")?.mode()))),
    );
    fs::write("/t/d/file", "").unwrap();
    fs::write("/t/d/ünïcödé 文件", "").unwrap();
    unix::symlink("file", "/t/d/link").unwrap();
    show("list", names("/t/d"));
    show("list a file", names("/t/a"));
    show("list nothing", names("/t/none"));
    let bytes = Path::new("/t/d").join(OsStr::from_bytes(b"not \xff UTF-8"));
    show("bytes", fs::write(&bytes, "x"));
    show(
        "bytes",
        fs::read_dir("/t/d")
            .map(|entries| entries.filter(|entry| entry.as_ref().unwrap().path() == bytes).count()),
    );
    fs::create_dir("/t/many").unwrap();
    for number in 0..500 {
        fs::write(format!("/t/many/a-file-with-a-long-name-{number}"), "").unwrap();
    }
    show("many", names("/t/many").map(|names| (names.len(), names[499].clone())));
    show("not empty", fs::remove_dir("/t/many"));
    show("rename", fs::rename("/t/many", "/t/d/e/many"));
    show("rename onto a file", fs::rename("/t/d/e", "/t/a"));
    show("rename into itself", fs::rename("/t/d", "/t/d/e/d"));
    show("rename nothing", fs::rename("/t/none", "/t/none2"));
    show("remove all", fs::remove_dir_all("/t/d"));
    show("remove all again", fs::remove_dir_all("/t/d"));
    show("list", names("/t"));
}

fn copies() {
    println!("[copies]");
    let content: Vec<u8> =
        (0..3_000_000u32).map(|number| (number.wrapping_mul(2_654_435_761) >> 24) as u8).collect();
    let mut writer = BufWriter::new(File::create("/t/large").unwrap());
    for part in content.chunks(1000) {
        writer.write_all(part).unwrap();
    }
    show("flush", writer.into_inner().map(|_| ()).map_err(io::Error::from));
    fs::set_permissions("/t/large", Permissions::from_mode(0o751)).unwrap();
    show("copy", fs::copy("/t/large", "/t/copy"));
    show("the same", fs::read("/t/copy").map(|bytes| bytes == content));
    show("mode", fs::metadata("/t/copy").map(|data| format!("{:o}", data.mode())));
    show("copy a folder", fs::copy("/t", "/t/folder"));
    show("copy nothing", fs::copy("/t/none", "/t/copy"));
    let mut target = Vec::new();
    show("io::copy", io::copy(&mut File::open("/t/large").unwrap().take(1_234_567), &mut target));
    println!("{}", target == content[..1_234_567]);
    show("full", File::options().write(true).open("/dev/full").and_then(|mut file| file.write_all(b"x")));
    show("null", File::options().write(true).open("/dev/null").and_then(|mut file| file.write(&content)));
    show(
        "zero",
        File::open("/dev/zero").and_then(|mut file| {
            let mut bytes = [1; 100];
            file.read_exact(&mut bytes).map(|()| bytes == [0; 100])
        }),
    );
    show("too short", File::open("/t/a").and_then(|mut file| file.read_exact(&mut [0; 1000])));
    fs::remove_file("/t/large").unwrap();
    fs::remove_file("/t/copy").unwrap();
}

fn paths() {
    println!("[paths]");
    let path = PathBuf::from("/t/folder/../name.tar.gz");
    println!("{:?} {:?} {:?} {:?}", path.file_name(), path.file_stem(), path.extension(), path.parent());
    println!("{:?}", path.components().collect::<Vec<_>>());
    println!("{:?} {:?}", path.with_extension("zip"), path.is_absolute());
    show("absolute", std::path::absolute("a/./b/../c").map(|path| path.ends_with("a/b/../c")));
    println!("{:?}", io::Error::from(ErrorKind::NotFound));
    println!("{}", io::Error::from_raw_os_error(9999));
    println!("{}", io::Error::other("our own text"));
}

fn main() {
    simple();
    options();
    positions();
    metadata();
    folders();
    copies();
    paths();
    show("remove", fs::remove_file("/t/a"));
    show("left", names("/t"));
}
