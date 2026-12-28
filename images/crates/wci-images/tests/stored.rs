//! Files that can change, compared with a simple model.

mod common;
use common::{Tar, now, stack_in, unpack};
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;
use wci_files::file_system::{Attributes, FileSystem, Kind, Node, Region};
use wci_files::{Change, Difference, Limits, Options};
use wci_images::{Digest, Memory, StoredFiles, open, open_container, open_volume};
use wci_testing::kill;
use wci_testing::model::{Content, Extended, Model, START, State};
use wci_testing::random::{Random, operation, perform};

/// Fails if two states differ. How much space a file takes up is not compared.
fn compare(real: &dyn FileSystem, model: &Model, when: &str) {
    let expected = model.0.lock().unwrap().clone();
    let actual = State::copy(real);
    let named = expected.files.iter().filter(|(_, file)| file.attributes.links > 0);
    let named: Vec<_> = named.map(|(node, _)| *node).collect();
    assert_eq!(actual.files.keys().copied().collect::<Vec<_>>(), named, "{when}: other files");
    for (node, expected) in &expected.files {
        // Files without a name can only be reached by their number.
        let mut attributes = real.attributes(*node).unwrap();
        attributes.blocks = 0;
        let mut wanted = expected.attributes;
        wanted.blocks = 0;
        assert_eq!(attributes, wanted, "{when}: attributes of node {node}");
        if let Some(actual) = actual.files.get(node) {
            assert!(actual.content == expected.content, "{when}: content of node {node}");
            assert_eq!(actual.extended, expected.extended, "{when}: attributes of node {node}");
            if let Content::Data(data) = &expected.content {
                compare_regions(real, *node, data, when);
            }
        }
    }
}

/// Fails if there is something in a hole, or if a file takes up more space than its data.
fn compare_regions(real: &dyn FileSystem, node: Node, data: &[u8], when: &str) {
    let (mut at, mut blocks) = (0, 0);
    while at < data.len() {
        let next = |at, region| real.find(node, at as u64, region).unwrap();
        let start = next(at, Region::Data).map_or(data.len(), |start| start as usize);
        let is_empty = data[at..start].iter().all(|byte| *byte == 0);
        assert!(is_empty, "{when}: node {node} has data between {at} and {start}");
        if start == data.len() {
            break;
        }
        at = next(start, Region::Hole).unwrap() as usize;
        assert!(at > start && at <= data.len(), "{when}: data of node {node} from {start} to {at}");
        blocks += (at - start).div_ceil(4096) as u64;
    }
    let attributes = real.attributes(node).unwrap();
    assert_eq!((attributes.kind, attributes.blocks), (Kind::File, blocks * 8), "{when}: {node}");
}

/// All differences between a directory of the image and one of now, by comparing everything in them.
fn differences(
    image: &State,
    model: &State,
    (old, new): (Option<Node>, Node),
    path: &[u8],
    all: &mut BTreeMap<Vec<u8>, Difference>,
) {
    let entries = |state: &State, node| match &state.files[&node].content {
        Content::Entries { entries, .. } => entries.clone(),
        _ => panic!("{node} is not a directory"),
    };
    let (old, new) = (old.map(|old| entries(image, old)).unwrap_or_default(), entries(model, new));
    let count = all.len();
    for name in old.keys().chain(new.keys()).collect::<BTreeSet<_>>() {
        let path = [path, b"/", name].concat();
        let (old, new) = (old.get(name).copied(), new.get(name).copied());
        let before = old.map(|old| &image.files[&old]);
        let Some((new, after)) = new.map(|new| (new, &model.files[&new])) else {
            all.insert(path, Difference::Deleted);
            continue;
        };
        let is_directory = after.attributes.kind.is_directory();
        let is_same = before.is_some_and(|before| {
            let main = |a: &Attributes| (a.kind, a.permissions, a.owner, a.group, a.device);
            let rest = |a: &Attributes| (a.modified, a.size);
            main(&before.attributes) == main(&after.attributes)
                && before.extended == after.extended
                && (is_directory
                    || rest(&before.attributes) == rest(&after.attributes)
                        && before.content == after.content)
        });
        if !is_same {
            let what = if before.is_some() { Difference::Changed } else { Difference::Added };
            all.insert(path.clone(), what);
        }
        if is_directory {
            let old = old.filter(|_| before.unwrap().attributes.kind.is_directory());
            differences(image, model, (old, new), &path, all);
        }
    }
    if all.len() > count && !path.is_empty() {
        all.entry(path.to_vec()).or_insert(Difference::Changed);
    }
}

struct Setup {
    storage: Memory,
    image: Option<wci_images::Digest>,
}

impl Setup {
    fn open(
        &self,
        write_later: bool,
        small_limits: bool,
    ) -> StoredFiles<<Memory as wci_images::Storage>::Store> {
        let limits = match small_limits {
            true => Limits { journal: 10_000, held: 20, freed: 10, unused: 8 * 1024 },
            false => Limits::default(),
        };
        let options = Options { write_later, limits, now: START, ..Options::default() };
        now(async {
            match &self.image {
                Some(image) => open_container(&self.storage, "test", image, options).await,
                None => open_volume(&self.storage, "test", options).await,
            }
        })
        .unwrap()
    }

    /// Fails if `changes` misses something, or mentions too much.
    fn compare_changes(
        &self,
        real: &StoredFiles<<Memory as wci_images::Storage>::Store>,
        model: &Model,
        when: &str,
    ) {
        let Some(image) = &self.image else { return };
        let image = State::copy(&now(open(&self.storage, image)).unwrap());
        let mut expected = BTreeMap::new();
        differences(&image, &model.0.lock().unwrap(), (Some(1), 1), b"", &mut expected);
        let changes = real.changes(&|_, _, _| false).unwrap();
        let actual: Vec<_> =
            changes.into_iter().map(|Change { what, path, .. }| (path, what)).collect();
        assert_eq!(actual, expected.into_iter().collect::<Vec<_>>(), "{when}: changes");
        self.compare_layer(real, &image, model, when);
    }

    /// All names of a file are in a layer, or none of them.
    fn compare_layer(
        &self,
        real: &StoredFiles<<Memory as wci_images::Storage>::Store>,
        image: &State,
        model: &Model,
        when: &str,
    ) {
        let changes = real.changes(&|_, _, _| false).unwrap();
        let mut expected: BTreeMap<_, _> =
            changes.iter().map(|change| (change.path.clone(), change.what)).collect();
        let mut names = BTreeMap::<_, Vec<_>>::new();
        names_below(&model.0.lock().unwrap(), 1, b"", &mut |path, node| {
            names.entry(node).or_default().push(path.to_vec());
        });
        for change in changes {
            let is_new_name = change.what == Difference::Added && !change.kind.is_directory();
            if !is_new_name || !image.files.contains_key(&change.node) {
                continue;
            }
            for path in &names[&change.node] {
                for (at, _) in
                    path.iter().enumerate().filter(|(at, byte)| **byte == b'/' && *at > 0)
                {
                    expected.entry(path[..at].to_vec()).or_insert(Difference::Changed);
                }
                expected.entry(path.clone()).or_insert(Difference::Changed);
            }
        }
        let layer = real.layer(&|_, _, _| false).unwrap();
        let actual: Vec<_> =
            layer.into_iter().map(|Change { what, path, .. }| (path, what)).collect();
        assert_eq!(actual, expected.into_iter().collect::<Vec<_>>(), "{when}: layer");
    }
}

/// Calls `found` with the path of each file, except for the top.
fn names_below(state: &State, directory: Node, path: &[u8], found: &mut dyn FnMut(&[u8], Node)) {
    if let Content::Entries { entries, .. } = &state.files[&directory].content {
        for (name, node) in entries {
            let path = [path, b"/", name].concat();
            found(&path, *node);
            names_below(state, *node, &path, found);
        }
    }
}

/// An image with a bit of everything.
fn example() -> Vec<Tar> {
    let big: String = (0..20_000).map(|n| char::from(b'a' + (n % 26) as u8)).collect();
    vec![
        Tar::new()
            .directory("dir", 0o755)
            .file("dir/a", "from the image")
            .pax(&[("SCHILY.xattr.security.capability", b"1"), ("SCHILY.xattr.user.a", b"2")])
            .file("dir/file", &big)
            .hard_link("b", "dir/file")
            .hard_link("dir/c", "dir/a")
            .directory("dir/dir", 0o700)
            .file("dir/dir/e", "deep")
            .symlink("e", "dir/a"),
        Tar::new().file("dir/a", "changed by a layer").directory("a", 0o755).file("a/empty", ""),
    ]
}

fn run(setup: &Setup, seed: u64, operations: i64) {
    let mut random = Random::new(seed);
    let write_later = seed.is_multiple_of(2);
    let small_limits = !seed.is_multiple_of(3);
    let mut real = setup.open(write_later, small_limits);
    let (model, _) = kill::start(&real);
    for time in 1..=operations {
        let state = model.0.lock().unwrap().clone();
        let operation = operation(&state, &mut random, time);
        let when = format!("seed {seed}, operation {time}, {operation:?}");
        let (actual, expected) =
            (perform(&real, &operation, time), perform(&model, &operation, time));
        assert_eq!(actual, expected, "{when}");
        match random.below(200) {
            0 => real.sync_all().unwrap(),
            1 => real.write_out().unwrap(),
            2 => {
                // Everything is still there after a restart.
                real.sync_all().unwrap();
                drop(real);
                real = setup.open(write_later, small_limits);
                model.0.lock().unwrap().forget_uses();
                compare(&real, &model, &format!("{when}, after opening it again"));
            }
            3..10 => {
                compare(&real, &model, &when);
                setup.compare_changes(&real, &model, &when);
            }
            _ => {}
        }
        if time % 50 == 0 {
            real.check().unwrap_or_else(|why| panic!("{when}: {why:?}"));
        }
    }
    compare(&real, &model, "at the end");
    setup.compare_changes(&real, &model, "at the end");
    real.check().unwrap();
}

#[test]
fn a_volume_behaves_like_the_model() {
    for seed in 0..40 {
        run(&Setup { storage: Memory::default(), image: None }, seed, 1500);
    }
}

#[test]
fn a_container_behaves_like_the_model() {
    for seed in 0..40 {
        let (storage, image) = stack_in(Memory::default(), example());
        run(&Setup { storage, image: Some(image) }, seed, 1500);
    }
}

#[test]
fn metadata_changes_do_not_copy_image_data() {
    use wci_files::ROOT;
    use wci_files::file_system::{Changes, Position};
    use wci_images::{Access, Storage};

    let (storage, image) = stack_in(Memory::default(), example());
    let fs = now(open_container(&storage, "cow", &image, Options::default())).unwrap();
    let (dir, _) = fs.lookup(ROOT, b"dir").unwrap();
    let (file, _) = fs.lookup(dir, b"file").unwrap();
    let original_size = fs.attributes(file).unwrap().size;
    assert_eq!(original_size, 20_000);

    // Metadata-only changes (chmod, chown, utimens, link, rename) must NOT copy file data.
    let changes = Changes {
        permissions: Some(0o600),
        owner: Some(1000),
        group: Some(1000),
        modified: Some(123_456_789),
        changed: Some(123_456_789),
        ..Changes::default()
    };
    fs.set_attributes(file, &changes).unwrap();
    fs.link(file, ROOT, b"hardlink", 200).unwrap();
    fs.rename(dir, b"file", dir, b"moved", 201).unwrap();
    fs.sync_all().unwrap();

    // The container's data store must still have 0 bytes (no blocks copied!).
    let summary = fs.check().unwrap();
    assert_eq!(summary.blocks, 0, "metadata-only changes copied data blocks");
    let data_store = now(storage.open("container-cow.data", Access::Read)).unwrap();
    assert_eq!(
        wci_files::Store::size(&data_store).unwrap(),
        0,
        "data store grew on metadata change"
    );
    drop(data_store);

    // Content still reads intact from the image.
    let mut buf = Vec::new();
    wci_testing::read_file(&fs, file, &mut vec![0; 4096], &mut |d| buf.extend_from_slice(d))
        .unwrap();
    assert_eq!(buf.len(), 20_000);
    assert_eq!(&buf[..4], b"abcd");
    assert!(fs.is_from_image(file) && !fs.is_from_image(dir));

    // First write triggers copy-on-write for touched blocks only; image stays untouched.
    fs.write(file, Position::At(0), &mut &b"WXYZ"[..], 300).unwrap();
    assert!(!fs.is_from_image(file));
    fs.sync_all().unwrap();
    let mut after = Vec::new();
    wci_testing::read_file(&fs, file, &mut vec![0; 4096], &mut |d| after.extend_from_slice(d))
        .unwrap();
    assert_eq!(&after[..8], b"WXYZefgh");
    assert_eq!(after.len(), 20_000);

    // The hard link shares the modified file.
    let (linked, _) = fs.lookup(ROOT, b"hardlink").unwrap();
    assert_eq!(linked, file);

    // The underlying image is completely unchanged.
    let ro = now(wci_images::open(&storage, &image)).unwrap();
    let (ro_dir, _) = ro.lookup(ROOT, b"dir").unwrap();
    let (ro_file, _) = ro.lookup(ro_dir, b"file").unwrap();
    let mut ro_buf = [0; 8];
    ro.read(ro_file, 0, &mut &mut ro_buf[..]).unwrap();
    assert!(ro.is_from_image(ro_file) && !ro.is_from_image(ro_dir));

    // A file has the same origin each time that somebody opens the image.
    let other = now(wci_images::open(&storage, &image)).unwrap();
    let origin = ro.origin(ro_file).unwrap();
    assert_eq!(other.origin(ro_file), Some(origin));
    // It says where the data is.
    let (layer, _) = unpack(&example().remove(0).finish(), 1000).unwrap();
    assert_eq!(Digest::from(origin.layer), Digest::of(&layer));
    assert_eq!(&layer[origin.position as usize..][..8], b"abcdefgh");
    assert_eq!(&ro_buf, b"abcdefgh");
    assert_eq!(ro.attributes(ro_file).unwrap().owner, 0);
}

#[test]
fn a_hole_gives_its_blocks_back() {
    use wci_files::ROOT;
    use wci_files::file_system::{New, Owner, Position};

    const BLOCK: u64 = 4096;
    let owner = Owner { permissions: 0o644, owner: 0, group: 0 };
    let (storage, image) = stack_in(Memory::default(), example());
    let open = || now(open_container(&storage, "test", &image, Options::default())).unwrap();
    let fs = open();
    let regions = |fs: &dyn FileSystem, node| {
        let (mut at, mut found) = (0, Vec::new());
        while let Some(start) = fs.find(node, at, Region::Data).unwrap() {
            at = fs.find(node, start, Region::Hole).unwrap().unwrap();
            found.push(start..at);
            if at == fs.attributes(node).unwrap().size {
                break;
            }
        }
        found
    };

    // Large enough that nothing of it is only in the journal.
    let node = fs.create(ROOT, b"new", New::File, owner, 1).unwrap();
    fs.write(node, Position::At(0), &mut &vec![7; 100 * BLOCK as usize + 5][..], 2).unwrap();
    assert_eq!(fs.check().unwrap().blocks, 100);
    fs.punch(node, 10 * BLOCK + 1, 20 * BLOCK + 1, 3).unwrap();
    let left = 11 * BLOCK..20 * BLOCK;
    assert_eq!(regions(&fs, node), [0..left.start, left.end..100 * BLOCK + 5]);
    assert_eq!(fs.check().unwrap().blocks, 91);
    assert_eq!(fs.attributes(node).unwrap().blocks, 92 * 8);
    // The last block goes as a whole, although the file ends in the middle of it.
    fs.punch(node, 50 * BLOCK, 100 * BLOCK + 5, 4).unwrap();
    assert_eq!(regions(&fs, node), [0..left.start, left.end..50 * BLOCK]);
    assert_eq!(fs.attributes(node).unwrap().size, 100 * BLOCK + 5);
    // Only a part of a block: it stays, with zeros in it.
    fs.punch(node, 30 * BLOCK + 1, 30 * BLOCK + 9, 5).unwrap();
    assert_eq!(fs.attributes(node).unwrap().blocks, 41 * 8);
    fs.sync_all().unwrap();
    drop(fs);

    let fs = open();
    let mut data = vec![0; 100 * BLOCK as usize + 5];
    fs.read(node, 0, &mut &mut data[..]).unwrap();
    let hole = |at: u64| {
        (10 * BLOCK + 1..20 * BLOCK + 1).contains(&at)
            || (30 * BLOCK + 1..30 * BLOCK + 9).contains(&at)
            || at >= 50 * BLOCK
    };
    assert!((0..).zip(&data).all(|(at, &byte)| byte == if hole(at) { 0 } else { 7 }));

    // At the end of a file of the image, a hole needs no blocks either. In front of other data of
    // the image it does, because without them that data would be there.
    let (dir, _) = fs.lookup(ROOT, b"dir").unwrap();
    let (file, _) = fs.lookup(dir, b"file").unwrap();
    let before = fs.check().unwrap().blocks;
    fs.punch(file, 3 * BLOCK, 20_000, 6).unwrap();
    assert_eq!(regions(&fs, file), [Range { start: 0, end: 3 * BLOCK }]);
    assert_eq!((fs.check().unwrap().blocks, fs.size()), (before, 100 * BLOCK + 5 + 20_000));
    fs.punch(file, BLOCK, 2 * BLOCK, 7).unwrap();
    let mut data = vec![0; 20_000];
    fs.read(file, 0, &mut &mut data[..]).unwrap();
    let expected = |at: usize| match at as u64 / BLOCK {
        0 | 2 => b'a' + (at % 26) as u8,
        _ => 0,
    };
    assert!((0..).zip(&data).all(|(at, &byte)| byte == expected(at)));
    fs.check().unwrap();
}

#[test]
fn the_way_up_from_a_removed_directory_stays() {
    use wci_files::ROOT;
    use wci_files::file_system::{Error, New, Owner};

    let owner = Owner { permissions: 0o755, owner: 0, group: 0 };
    let fs = now(open_volume(&Memory::default(), "test", Options::default())).unwrap();
    let above = fs.create(ROOT, b"above", New::Directory, owner, 1).unwrap();
    let below = fs.create(above, b"below", New::Directory, owner, 1).unwrap();
    fs.remove(above, b"below", true, 2).unwrap();
    fs.remove(ROOT, b"above", true, 3).unwrap();
    fs.release(above);
    // Only the lower one is in use, but it needs the other one.
    assert_eq!(fs.lookup(below, b"..").unwrap().0, above);
    assert_eq!(fs.lookup(above, b"..").unwrap().0, ROOT);
    assert_eq!(fs.create(below, b"new", New::File, owner, 4), Err(Error::NOT_FOUND));
    assert_eq!(fs.check().unwrap().nameless, 2);
    fs.release(above);
    fs.release(below);
    assert_eq!(fs.check().unwrap().nameless, 0);
    assert_eq!(fs.attributes(above), Err(Error::STALE));
}

/// A file system without the numbers of its nodes: what is at each path, and which other paths are
/// the same file.
fn paths(fs: &dyn FileSystem) -> BTreeMap<String, (Attributes, Content, Extended, Vec<String>)> {
    let state = State::copy(fs);
    let mut paths: BTreeMap<String, Node> = BTreeMap::from([(String::new(), fs.root())]);
    let mut directories = vec![(String::new(), fs.root())];
    while let Some((path, node)) = directories.pop() {
        let Content::Entries { entries, .. } = &state.files[&node].content else { continue };
        for (name, &node) in entries {
            let path = format!("{path}/{}", str::from_utf8(name).unwrap());
            paths.insert(path.clone(), node);
            directories.push((path, node));
        }
    }
    let same = |node: Node| {
        let same = paths.iter().filter(|(_, other)| **other == node);
        same.map(|(path, _)| path.clone()).collect::<Vec<_>>()
    };
    let describe = |node: Node| {
        let file = &state.files[&node];
        let content = match &file.content {
            Content::Entries { .. } => Content::Nothing,
            other => other.clone(),
        };
        let attributes = Attributes { blocks: 0, ..file.attributes };
        (attributes, content, file.extended.clone(), same(node))
    };
    paths.iter().map(|(path, &node)| (path.clone(), describe(node))).collect()
}

#[test]
fn a_volume_gets_what_the_image_has() {
    const NOW: i64 = 1000;
    let mut special = Tar::header(tar::EntryType::Fifo, 0o620);
    special.set_uid(7);
    let private = |kind| {
        let mut header = Tar::header(kind, 0o4750);
        header.set_uid(70);
        header.set_gid(71);
        header
    };
    let big: String = (0..700_000).map(|n| char::from(b'a' + (n % 26) as u8)).collect();
    let layer = Tar::new()
        .entry(private(tar::EntryType::Directory), "data", b"")
        .file("data/one", &big)
        .directory("data/sub", 0o755)
        .hard_link("data/sub/hard", "data/one")
        .symlink("data/sub/soft", "../one")
        .directory("data/sub/empty", 0o1777)
        .entry(special, "data/pipe", b"")
        .pax(&[("SCHILY.xattr.security.capability", b"what it may do")])
        .entry(private(tar::EntryType::Regular), "data/program", b"12345");
    let (storage, image) = stack_in(Memory::default(), vec![layer]);
    let options = || Options { now: NOW, ..Options::default() };
    let container = now(open_container(&storage, "test", &image, options())).unwrap();
    let volume = now(open_volume(&storage, "test", options())).unwrap();
    let (data, _) = container.lookup(container.root(), b"data").unwrap();
    let mut pauses = 0;
    let fill = |pause: &mut dyn FnMut()| {
        wci_files::fill((&volume, volume.root()), (&container, data), NOW, pause).unwrap()
    };
    assert!(fill(&mut || pauses += 1));
    // One for each file, and two inside of the large one.
    assert_eq!(pauses, 7 + 2);
    assert!(volume.check().unwrap().nameless == 0);

    // The same files, except that those parts of the volume that got entries are new.
    let all = paths(&container);
    let mut expected: BTreeMap<_, _> = (all.into_iter())
        .filter_map(|(path, file)| Some((path.strip_prefix("/data")?.to_string(), file)))
        .collect();
    for (path, (attributes, _, _, same)) in &mut expected {
        (attributes.changed, attributes.created) = (NOW, NOW);
        if matches!(&**path, "" | "/sub") {
            attributes.modified = NOW;
        }
        same.iter_mut().for_each(|path| *path = path.strip_prefix("/data").unwrap().to_string());
    }
    let actual = paths(&volume);
    assert_eq!(actual.keys().collect::<Vec<_>>(), expected.keys().collect::<Vec<_>>());
    for (path, expected) in &expected {
        let actual = &actual[path];
        assert_eq!(actual.0, expected.0, "attributes of {path}");
        assert!(actual.1 == expected.1, "contents of {path}");
        assert_eq!(actual.2, expected.2, "extended attributes of {path}");
        assert_eq!(actual.3, expected.3, "names of {path}");
    }

    // A volume that has something in it stays as it is.
    assert!(!fill(&mut || panic!("there is nothing to do")));
}

#[test]
fn a_damaged_index_is_not_replaced_by_a_new_one() {
    use wci_files::Store;
    use wci_files::file_system::{New, Owner};
    use wci_images::{Access, Storage};

    let storage = Memory::default();
    let open = || now(open_volume(&storage, "test", Options::default()));
    let index = || now(storage.open("volume-test.index", Access::Write)).unwrap();
    let owner = Owner { permissions: 0o755, owner: 0, group: 0 };
    let volume = open().unwrap();
    volume.create(volume.root(), b"directory", New::Directory, owner, 1).unwrap();
    volume.sync_all().unwrap();
    drop(volume);
    // There is no data in the other store that could show that this was a file system once.
    let mut header = [0; 64];
    index().read(4096, &mut header).unwrap();
    for (place, byte) in [(4096, 0xff), (4096 + 7, b'2'), (0, 1)] {
        index().write(4096, &[0; 64]).unwrap();
        index().write(place, &[byte]).unwrap();
        assert!(open().is_err(), "{byte} at {place}");
        index().write(place, &[0]).unwrap();
    }
    index().write(4096, &header).unwrap();
    assert!(open().unwrap().lookup(wci_files::ROOT, b"directory").is_ok());

    // Creating it was interrupted, so there was never anything in it.
    index().write(4096 + 20, &[0; 44]).unwrap();
    assert!(open().unwrap().lookup(wci_files::ROOT, b"directory").is_err());
}
