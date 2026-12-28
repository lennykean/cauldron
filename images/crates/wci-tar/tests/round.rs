//! Writes archives, and reads them with our own scanner and with another crate.

use std::io::Read;
use wci_tar::{END, Entry, EntryKind, Error, Header, Scanner, Sink, padding};

#[derive(Default)]
struct Files(Vec<(Entry, Vec<u8>)>);

impl Sink<Error> for Files {
    fn entry(&mut self, entry: Entry) -> Result<(), Error> {
        self.0.push((entry, Vec::new()));
        Ok(())
    }

    fn data(&mut self, data: &[u8]) -> Result<(), Error> {
        self.0.last_mut().unwrap().1.extend_from_slice(data);
        Ok(())
    }
}

fn scan(archive: &[u8], step: usize) -> Files {
    let mut files = Files::default();
    let mut scanner = Scanner::new();
    archive.chunks(step).for_each(|piece| scanner.read(piece, &mut files).unwrap());
    scanner.finish().unwrap();
    files
}

const PLAIN: Header = Header {
    kind: EntryKind::File,
    path: b"file",
    link: b"",
    mode: 0o644,
    owner: 0,
    group: 0,
    modified: 1_700_000_000,
    size: 0,
    device: (0, 0),
    xattrs: &[],
};

#[test]
fn everything_comes_back() {
    let long = [&b"folder/"[..], &[b'a'; 90], b"/", &[b'b'; 99]].concat();
    let too_long = [&[b'a'; 200][..], b"/", &[b'b'; 120]].concat();
    let deep = [[b'd'; 9].as_slice(); 40].join(&b'/');
    let folder = [&b"x/"[..], &[b'y'; 98], b"/"].concat();
    let target = [b't'; 101];
    let xattrs = [
        (b"security.capability".to_vec(), vec![1, 0, b'\n', 255]),
        (b"user.empty".to_vec(), vec![]),
    ];
    let contents: [&[u8]; 4] = [b"", b"x", &[7; 512], &[9; 513]];
    let headers = [
        Header { size: 1, ..PLAIN },
        Header { path: &long, size: 512, ..PLAIN },
        Header { path: &too_long, size: 513, mode: 0o7777, ..PLAIN },
        Header { path: &deep, kind: EntryKind::Symlink, link: &target, ..PLAIN },
        Header {
            path: "grün".as_bytes(),
            kind: EntryKind::HardLink,
            link: "größer".as_bytes(),
            ..PLAIN
        },
        Header { path: &folder, kind: EntryKind::Directory, mode: 0o1777, ..PLAIN },
        Header { owner: 1 << 21, group: u32::MAX, modified: -5, ..PLAIN },
        Header { kind: EntryKind::CharDevice, device: (1, 0x1f_ffff), modified: 0, ..PLAIN },
        Header { kind: EntryKind::BlockDevice, device: (8, 1), modified: 1 << 33, ..PLAIN },
        Header { kind: EntryKind::Pipe, xattrs: &xattrs[..1], ..PLAIN },
    ];
    let mut archive = Vec::new();
    for header in &headers {
        header.write(&mut archive);
        let content = contents.iter().find(|content| content.len() as u64 == header.size).unwrap();
        archive.extend_from_slice(content);
        archive.resize(archive.len() + padding(header.size), 0);
        assert_eq!(archive.len() % 512, 0);
    }
    archive.resize(archive.len() + END, 0);

    for step in [1, 7, 512, 1000, archive.len()] {
        let files = scan(&archive, step).0;
        assert_eq!(files.len(), headers.len());
        for ((entry, data), header) in files.iter().zip(&headers) {
            assert_eq!((&entry.path[..], &entry.link[..]), (header.path, header.link));
            assert_eq!((entry.kind, entry.mode), (header.kind, header.mode));
            assert_eq!((entry.owner, entry.group), (header.owner, header.group));
            assert_eq!(entry.modified, header.modified * 1_000_000_000);
            assert_eq!((entry.size, entry.device), (header.size, header.device));
            assert_eq!(entry.xattrs, header.xattrs);
            assert!(contents.contains(&&data[..]) && data.len() as u64 == header.size);
            assert_eq!(&archive[entry.position as usize..][..data.len()], &data[..]);
        }
    }

    // Another program understands it too.
    let mut other = tar::Archive::new(&archive[..]);
    let mut count = 0;
    for (entry, header) in other.entries().unwrap().zip(&headers) {
        let mut entry = entry.unwrap();
        assert_eq!(&entry.path_bytes()[..], header.path);
        assert_eq!(entry.link_name_bytes().as_deref().unwrap_or_default(), header.link);
        assert_eq!(entry.header().mode().unwrap(), header.mode);
        let mut data = Vec::new();
        entry.read_to_end(&mut data).unwrap();
        assert_eq!(data.len() as u64, header.size);
        count += 1;
    }
    assert_eq!(count, headers.len());
}

#[test]
fn every_length_of_a_path_works() {
    for len in 1..400 {
        // A slash every 60 bytes.
        let path: Vec<u8> =
            (0..len).map(|at| if at % 60 == 59 && at + 1 < len { b'/' } else { b'n' }).collect();
        let mut archive = Vec::new();
        Header { path: &path, ..PLAIN }.write(&mut archive);
        Header { path: &path, link: &path, kind: EntryKind::HardLink, ..PLAIN }.write(&mut archive);
        let files = scan(&archive, 512).0;
        assert_eq!(files[0].0.path, path);
        assert_eq!((&files[1].0.path, &files[1].0.link), (&path, &path));
    }
}

#[test]
fn an_archive_that_ends_too_early_is_an_error() {
    let mut archive = Vec::new();
    Header { size: 600, ..PLAIN }.write(&mut archive);
    let start = archive.len();
    archive.resize(start + 1024, 1);
    for (len, is_complete) in [
        (100, false),
        (start, false),
        (start + 599, false),
        // Only the zeros after the file are missing.
        (start + 600, true),
        (start + 1023, true),
        (start + 1024, true),
    ] {
        let mut scanner = Scanner::new();
        scanner.read(&archive[..len], &mut Files::default()).unwrap();
        assert_eq!(scanner.finish().is_ok(), is_complete, "{len}");
    }
}
