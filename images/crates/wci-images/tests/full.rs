//! Storage that has no room left, also in the middle of a write.

mod common;
use common::{disk::Disk, now};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::SeqCst};
use wci_files::file_system::{
    Error as Errno, FileSystem, Input, New, Node, Owner, Place, Position, Result as FsResult,
};
use wci_files::{Limits, Options, Store};
use wci_images::{Access, Memory, Result, Storage, StoredFiles, open_volume};
use wci_testing::random::Random;

/// Stores that take this many more bytes, all of them together.
#[derive(Clone, Default)]
struct Small {
    stores: Memory,
    room: Arc<AtomicU64>,
    /// As soon as a write has failed, somebody else deletes something.
    recovers: Arc<AtomicBool>,
    /// How many flushes there are until one fails, although everything was written. 0 means that none
    /// does.
    flushes: Arc<AtomicU64>,
}

struct SmallStore {
    store: <Memory as Storage>::Store,
    storage: Small,
}

impl Small {
    fn set_room(&self, room: u64) {
        self.room.store(room, SeqCst);
    }

    /// What is in the stores now, as after a crash.
    fn copy(&self) -> Small {
        let copy = Small::default();
        copy.set_room(u64::MAX);
        for name in ["volume-test.data", "volume-test.index"] {
            let from = now(self.stores.open(name, Access::Read)).unwrap();
            let mut data = vec![0; from.size().unwrap() as usize];
            from.read(0, &mut data).unwrap();
            now(copy.stores.open(name, Access::Write)).unwrap().write(0, &data).unwrap();
        }
        copy
    }

    fn open(&self, limits: Limits) -> StoredFiles<SmallStore> {
        now(open_volume(self, "test", Options { now: 1, limits, ..Options::default() })).unwrap()
    }
}

impl Storage for Small {
    type Store = SmallStore;

    async fn open(&self, name: &str, access: Access) -> Result<SmallStore> {
        Ok(SmallStore { store: self.stores.open(name, access).await?, storage: self.clone() })
    }
}

impl Store for SmallStore {
    fn read(&self, position: u64, to: &mut [u8]) -> FsResult<usize> {
        self.store.read(position, to)
    }

    fn write(&self, position: u64, from: &[u8]) -> FsResult<()> {
        let take = |room: u64| room.checked_sub(from.len() as u64);
        if self.storage.room.try_update(SeqCst, SeqCst, take).is_err() {
            if self.storage.recovers.load(SeqCst) {
                self.storage.set_room(u64::MAX);
            }
            return Err(Errno::NO_SPACE);
        }
        self.store.write(position, from)
    }

    fn size(&self) -> FsResult<u64> {
        self.store.size()
    }

    fn resize(&self, size: u64) -> FsResult<()> {
        self.store.resize(size)
    }

    fn flush(&self) -> FsResult<()> {
        let left = self.storage.flushes.load(SeqCst);
        self.storage.flushes.store(left.saturating_sub(1), SeqCst);
        if left == 1 { Err(Errno::IO) } else { self.store.flush() }
    }
}

/// Data in several places, as programs pass it to `writev`.
struct Pieces(Vec<Vec<u8>>);

impl Pieces {
    fn new(random: &mut Random) -> Pieces {
        let count = 1 + random.below(4);
        let mut piece = || {
            let len = [1, 100, 4096, 10_000, 70_000][random.below(5) as usize];
            let fill = 1 + random.below(255) as u8;
            vec![fill; 1 + random.below(len) as usize]
        };
        Pieces((0..count).map(|_| piece()).collect())
    }
}

impl Input for Pieces {
    fn left(&self) -> usize {
        self.0.iter().map(Vec::len).sum()
    }

    fn read(&mut self, to: &mut [u8]) -> FsResult<()> {
        let all = self.0.concat();
        to.copy_from_slice(&all[..to.len()]);
        self.advance(to.len());
        Ok(())
    }

    fn place(&self) -> Place<&[u8]> {
        Place::Here(self.0.first().map_or(&[], |piece| piece))
    }

    fn advance(&mut self, mut len: usize) {
        while len > 0 {
            let taken = len.min(self.0[0].len());
            self.0[0].drain(..taken);
            len -= taken;
            if self.0[0].is_empty() {
                self.0.remove(0);
            }
        }
    }
}

fn contents(files: &dyn FileSystem, node: Node) -> Vec<u8> {
    let mut data = vec![0xee; files.attributes(node).unwrap().size as usize];
    files.read(node, 0, &mut &mut data[..]).unwrap();
    data
}

const OWNER: Owner = Owner { permissions: 0o644, owner: 0, group: 0 };

#[test]
fn a_write_says_exactly_what_a_full_storage_took() {
    let (mut parts, mut failures) = (0, 0);
    for seed in 0..60 {
        let mut random = Random::new(seed);
        let storage = Small::default();
        storage.recovers.store(seed % 3 == 0, SeqCst);
        storage.set_room(u64::MAX);
        let files = storage.open(Limits::default());
        let node = files.create(files.root(), b"file", New::File, OWNER, 1).unwrap();
        let mut expected: Vec<u8> = Vec::new();
        for time in 2..60 {
            let mut data = Pieces::new(&mut random);
            let all = data.0.concat();
            let farthest = [1, 10_000, 200_000][random.below(3) as usize];
            let start = random.below(farthest);
            let when = format!("seed {seed}, time {time}: {} bytes at {start}", all.len());
            storage.set_room(random.below(2 * all.len() as u64));
            let result = files.write(node, Position::At(start), &mut data, time);
            storage.set_room(u64::MAX);
            match result {
                Ok(written) => {
                    assert_eq!(written.start, start, "{when}");
                    assert!(written.end > start, "{when}");
                    let len = (written.end - start) as usize;
                    parts += u32::from(len < all.len());
                    expected.resize(expected.len().max(written.end as usize), 0);
                    expected[start as usize..][..len].copy_from_slice(&all[..len]);
                }
                Err(error) => {
                    assert_eq!(error, Errno::NO_SPACE, "{when}");
                    failures += 1;
                }
            }
            assert!(contents(&files, node) == expected, "{when}");
            files.check().unwrap_or_else(|why| panic!("{when}: {why:?}"));
        }
        files.sync_all().unwrap();
        drop(files);
        let files = storage.open(Limits::default());
        files.check().unwrap();
        assert!(contents(&files, node) == expected, "seed {seed}, after opening it again");
    }
    // Otherwise this has not tested much.
    assert!(parts > 200 && failures > 200, "{parts} parts, {failures} failures");
}

/// With small limits, blocks that were held in memory often have to go to the data store. That can
/// fail in the middle, too.
/// This is how the editor saves. If there is no room, the old file is the only copy.
#[test]
fn a_full_storage_leaves_the_old_contents_of_a_file() {
    let (mut replaced, mut failures) = (0, 0);
    for seed in 0..60 {
        let mut random = Random::new(seed);
        let storage = Small::default();
        storage.set_room(u64::MAX);
        let files = storage.open(Limits::default());
        let node = files.create(files.root(), b"file", New::File, OWNER, 1).unwrap();
        let mut expected: Vec<u8> = Vec::new();
        for time in 2..60 {
            let mut data = Pieces::new(&mut random);
            let all = data.0.concat();
            let when = format!("seed {seed}, time {time}: {} bytes", all.len());
            storage.set_room(random.below(2 * all.len() as u64));
            let result = files.replace(node, &mut data, time);
            storage.set_room(u64::MAX);
            match result {
                Ok(()) => (expected, replaced) = (all, replaced + 1),
                Err(error) => {
                    assert_eq!(error, Errno::NO_SPACE, "{when}");
                    failures += 1;
                }
            }
            assert!(contents(&files, node) == expected, "{when}");
        }
        files.sync(files.root()).unwrap();
        let again = storage.open(Limits::default());
        assert!(contents(&again, node) == expected, "seed {seed}, opened again");
        // This also finds blocks that a failed attempt has taken and not given back.
        files.check().unwrap();
        again.check().unwrap();
    }
    assert!(replaced > 100 && failures > 100, "{replaced} worked, {failures} did not");
}

#[test]
fn a_staged_save_keeps_one_complete_version_after_a_crash() {
    let storage = Small::default();
    storage.set_room(u64::MAX);
    let limits = Limits { journal: 4096, ..Limits::default() };
    let files = storage.open(limits);
    let node = files.create(files.root(), b"draft", New::File, OWNER, 1).unwrap();
    let old = vec![1; 1024 * 1024];
    let new = vec![2; 600_123];
    files.replace(node, &mut &old[..], 2).unwrap();
    let staged = files.stage(OWNER, 3).unwrap();
    for part in new.chunks(65_536) {
        files.write(staged, Position::End, &mut &part[..], 4).unwrap();
    }
    files.sync_all().unwrap();
    let before = storage.copy().open(limits);
    assert!(contents(&before, node) == old);
    assert_eq!(before.check().unwrap().nameless, 0);

    files.replace_from(node, staged, 5).unwrap();
    // The machine ends before it can release the staging file.
    let after = storage.copy().open(limits);
    assert!(contents(&after, node) == new);
    assert_eq!(after.check().unwrap().nameless, 0);
    files.release(staged);
    files.sync_all().unwrap();
    assert_eq!(files.check().unwrap().nameless, 0);
    let another = files.stage(OWNER, 6).unwrap();
    files.write(another, Position::End, &mut &old[..], 7).unwrap();
    files.check().unwrap();
    assert!(contents(&files, node) == new);
    files.release(another);
}

#[test]
fn what_a_full_storage_has_not_taken_yet_is_not_lost() {
    let limits = Limits { journal: 10_000, held: 4, freed: 4, unused: 8 * 1024 };
    for seed in 0..200 {
        let mut random = Random::new(seed);
        let storage = Small::default();
        storage.set_room(u64::MAX);
        let mut files = storage.open(limits);
        let nodes: Vec<Node> = (0..4u8)
            .map(|name| files.create(files.root(), &[b'a' + name], New::File, OWNER, 1).unwrap())
            .collect();
        let mut expected = vec![Vec::new(); nodes.len()];
        for time in 2..150 {
            let index = random.below(nodes.len() as u64) as usize;
            let (start, len) = (random.below(12_000) as usize, 1 + random.below(6000) as usize);
            let data = vec![1 + random.below(255) as u8; len];
            let when = format!("seed {seed}, time {time}: {len} bytes at {start} in file {index}");
            storage.set_room(if random.below(3) == 0 { u64::MAX } else { random.below(20_000) });
            match files.write(nodes[index], Position::At(start as u64), &mut &data[..], time) {
                Ok(written) => {
                    let end = written.end as usize;
                    let old: &mut Vec<u8> = &mut expected[index];
                    old.resize(old.len().max(end), 0);
                    old[start..end].copy_from_slice(&data[..end - start]);
                }
                Err(error) => assert_eq!(error, Errno::NO_SPACE, "{when}"),
            }
            if random.below(4) == 0 {
                // This also moves blocks, and there can be too little room for their copies.
                files.sync_soon();
            }
            storage.set_room(u64::MAX);
            if random.below(8) == 0 {
                files.sync_all().unwrap();
                drop(files);
                files = storage.open(limits);
                files.check().unwrap_or_else(|why| panic!("{when}: {why:?}"));
            }
            for (&node, expected) in nodes.iter().zip(&expected) {
                assert!(contents(&files, node) == *expected, "{when}: file {node}");
            }
        }
    }
}

/// Somebody installs a lot of packages, works on some files, and deletes the packages.
#[test]
fn the_room_of_deleted_files_comes_back_although_newer_ones_are_behind_them() {
    let disk = Disk::default();
    let limits = Limits { unused: 64 * 1024, ..Limits::default() };
    let open = || {
        let options = Options { limits, now: 1, ..Options::default() };
        now(open_volume(&disk, "test", options)).unwrap()
    };
    let files = open();
    let size = || disk.contents().iter().find(|(name, _)| name.contains("data")).unwrap().1.len();
    let mut random = Random::new(5);
    let mut write = |name: String, len: usize| {
        let node = files.create(files.root(), name.as_bytes(), New::File, OWNER, 1).unwrap();
        let data: Vec<u8> = (0..len).map(|_| random.next() as u8).collect();
        files.write(node, Position::At(0), &mut &data[..], 1).unwrap();
        // Nobody has it open any more.
        files.release(node);
        (node, data)
    };
    let mut kept = vec![write("before".into(), 70_000)];
    for number in 0..500 {
        write(format!("package-{number}"), 40_000);
        if number % 50 == 0 {
            kept.push(write(format!("between-{number}"), 20_000));
        }
    }
    kept.push(write("after".into(), 300_000));
    assert!(files.sync_soon());
    let whole = size();
    assert!(whole > 18_000_000, "{whole}");
    for number in 0..500 {
        let name = format!("package-{number}");
        files.remove(files.root(), name.as_bytes(), false, 2).unwrap();
    }
    // Each time, it moves only a part.
    for _ in 0..5 {
        assert!(files.sync_soon());
        files.check().unwrap();
    }
    let used: usize = kept.iter().map(|(_, data)| data.len().next_multiple_of(4096)).sum();
    assert!(size() <= used + 64 * 1024, "{} of {whole} bytes, and {used} are used", size());
    drop(files);
    let files = open();
    for (node, data) in &kept {
        assert!(contents(&files, *node) == *data);
    }
}

/// Everything that was written is in the stores, but one of them could not say that it is safe. If
/// that happens right after a snapshot, the journal must not go on behind the old one: the next start
/// would only look at the new one.
#[test]
fn a_flush_that_fails_does_not_bring_back_old_data() {
    let limits = Limits { journal: 3000, held: 40, freed: 4, unused: 8 * 1024 };
    let mut failures = 0;
    for seed in 0..200 {
        let mut random = Random::new(seed);
        let storage = Small::default();
        storage.set_room(u64::MAX);
        let files = storage.open(limits);
        let mut all = Vec::new();
        for time in 2..40u8 {
            storage.flushes.store(random.below(6), SeqCst);
            let node = files.create(files.root(), &[time], New::File, OWNER, 1).unwrap();
            let data = vec![time; 1 + random.below(5000) as usize];
            files.write(node, Position::At(0), &mut &data[..], 1).unwrap();
            all.push((node, data));
            failures += u32::from(random.below(4) == 0 && files.sync_all().is_err());
            // Whoever is killed now loses nothing.
            let after = storage.copy().open(limits);
            for (index, (node, data)) in all.iter().enumerate() {
                let found = after.attributes(*node).map(|_| contents(&after, *node));
                assert!(
                    found.as_ref() == Ok(data),
                    "seed {seed}, time {time}: file {index} is lost"
                );
            }
        }
    }
    assert!(failures > 100, "{failures} failures");
}
