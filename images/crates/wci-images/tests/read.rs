//! The read interface: look up, list, attributes, links and data.

mod common;
use common::*;
use wci_files::ROOT;
use wci_files::file_system::{Error, FileSystem, Kind, device_number};

#[test]
fn reads_at_any_position() {
    let big: String = (0..100_000).map(|n| char::from(b'a' + (n % 26) as u8)).collect();
    let fs =
        stack(vec![Tar::new().file("small", "0123456789").file("big", &big).file("empty", "")]);
    let small = find(&fs, "small").unwrap();
    let read = |position| {
        let mut buffer = [0; 4];
        let mut rest = &mut buffer[..];
        fs.read(small, position, &mut rest).unwrap();
        let len = 4 - rest.len();
        buffer[..len].to_vec()
    };
    assert_eq!(read(3), b"3456");
    assert_eq!(read(8), b"89");
    for position in [10, 11, u64::MAX] {
        assert_eq!(read(position), b"");
    }
    assert_eq!(text(&fs, "big"), big);
    assert_eq!(text(&fs, "empty"), "");
}

#[test]
fn listing_continues_after_any_name() {
    let mut tar = Tar::new();
    for name in ["b", "a", "a.b", "a-b", "Z", "é", "a/b"] {
        tar = match name {
            "a" => tar.directory(name, 0o755),
            _ => tar.file(name, ""),
        };
    }
    let fs = stack(vec![tar]);
    let names = |after: &[u8]| -> Vec<String> {
        let mut names = Vec::new();
        fs.list(ROOT, after, &mut |entry| {
            names.push(String::from_utf8(entry.name.to_vec()).unwrap());
            true
        })
        .unwrap();
        names
    };
    assert_eq!(names(b""), ["Z", "a", "a-b", "a.b", "b", "é"]);
    assert_eq!(names(b"a-b"), ["a.b", "b", "é"]);
    // This name does not exist, as if it was deleted in the meantime.
    assert_eq!(names(b"a-c"), ["a.b", "b", "é"]);
    assert_eq!(names(b"\xff"), [""; 0]);
    let mut first = None;
    fs.list(ROOT, b"Z", &mut |entry| {
        first = Some((entry.kind, entry.node));
        false
    })
    .unwrap();
    assert_eq!(first, Some((Kind::Directory, find(&fs, "a").unwrap())));
}

#[test]
fn wrong_requests_get_linux_error_numbers() {
    let fs = stack(vec![Tar::new().file("f", "x").symlink("l", "f").symlink("loop", "loop")]);
    let (file, link) = (find(&fs, "f").unwrap(), fs.lookup(ROOT, b"l").unwrap().0);
    let mut buffer = [0; 1];
    let mut read = |node| fs.read(node, 0, &mut &mut buffer[..]);
    assert_eq!(fs.lookup(ROOT, b"nope"), Err(Error::NOT_FOUND));
    assert_eq!(fs.lookup(ROOT, &[b'x'; 256]), Err(Error::NAME_TOO_LONG));
    assert_eq!(fs.lookup(file, b"x"), Err(Error::NOT_A_DIRECTORY));
    assert_eq!(fs.list(file, b"", &mut |_| true), Err(Error::NOT_A_DIRECTORY));
    assert_eq!(read(ROOT), Err(Error::IS_A_DIRECTORY));
    assert_eq!(read(link), Err(Error::INVALID));
    assert_eq!(fs.read_link(file, &mut []), Err(Error::INVALID));
    assert_eq!(find(&fs, "loop"), Err(Error::TOO_MANY_LINKS));
    assert_eq!(fs.remove(ROOT, b"f", false, 0), Err(Error::READ_ONLY));
    for node in [0, 5, u64::MAX] {
        assert_eq!(fs.attributes(node), Err(Error::STALE));
    }
}

#[test]
fn keeps_owners_modes_times_devices_and_extended_attributes() {
    let mut file = Tar::header(tar::EntryType::Regular, 0o4755);
    file.set_uid(3_000_000_000); // Too large for the usual octal field.
    file.set_gid(101);
    let mut device = Tar::header(tar::EntryType::Char, 0o666);
    device.set_device_major(1).unwrap();
    device.set_device_minor(3).unwrap();
    let mut old = Tar::header(tar::EntryType::Regular, 0o644);
    old.set_mtime(0);
    let capability = b"\x01\0\0\x02\0\x04\0\0\0\0\0\0\0\0\0\0\0\0\0\0";
    let fs = stack(vec![
        Tar::new()
            .pax(&[("mtime", b"1700000001.5"), ("SCHILY.xattr.security.capability", capability)])
            .entry(file, "program", b"x")
            .entry(device, "null", b"")
            .entry(Tar::header(tar::EntryType::Fifo, 0o600), "pipe", b"")
            .pax(&[("mtime", b"-5")])
            .entry(old, "old", b""),
    ]);
    let program = attributes(&fs, "program");
    assert_eq!((program.permissions, program.owner, program.group), (0o4755, 3_000_000_000, 101));
    assert_eq!(program.modified, 1_700_000_001_500_000_000);
    let null = attributes(&fs, "null");
    assert_eq!((null.kind, null.device), (Kind::CharDevice, device_number(1, 3)));
    assert_eq!(attributes(&fs, "pipe").kind, Kind::Pipe);
    assert_eq!(attributes(&fs, "old").modified, 0);
    let extended = |path| wci_testing::extended(&fs, find(&fs, path).unwrap()).unwrap();
    let expected = (b"security.capability".to_vec(), capability.to_vec());
    assert_eq!(extended("program").into_iter().collect::<Vec<_>>(), [expected]);
    assert!(extended("null").is_empty());
}

#[test]
fn long_names_work_in_both_formats() {
    let long = format!("{}/{}", "d".repeat(150), "f".repeat(255));
    let mut gnu = tar::Header::new_gnu();
    gnu.set_mode(0o644);
    let fs = stack(vec![
        Tar::new()
            .entry(gnu, &format!("gnu/{long}"), b"1") // The tar crate uses GNU's `L` entries.
            .pax(&[("path", format!("pax/{long}").as_bytes())])
            .file("ignored", "2")
            .symlink("link", &long)
            .pax(&[("path", b"not-utf8-\xff")])
            .file("ignored", "3"),
    ]);
    assert_eq!(text(&fs, &format!("gnu/{long}")), "1");
    assert_eq!(text(&fs, &format!("pax/{long}")), "2");
    assert_eq!(target(&fs, "link"), long.as_bytes());
    assert!(fs.lookup(ROOT, b"not-utf8-\xff").is_ok());
}
