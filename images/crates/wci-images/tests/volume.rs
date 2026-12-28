//! A volume that several containers use at the same time. Here, everything that would be a worker in
//! a browser is a thread.

mod common;
use common::now;
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::thread::{JoinHandle, spawn};
use wci_files::file_system::{Changes, Error, Event, FileSystem, New, Node, Owner, Position, What};
use wci_files::volume::{ThreadMemory, VolumeClient, VolumeServer, deliver};
use wci_files::{Listener, Options, ROOT, Summary};
use wci_images::{Memory, open_volume};
use wci_testing::model::{Model, START, State};
use wci_testing::random::{Random, perform, simple_operation};

const OWNER: Owner = Owner { permissions: 0o644, owner: 0, group: 0 };

/// Starts the worker of a volume. When it stops, it returns the result of a check.
fn start(storage: &Memory) -> (ThreadMemory, JoinHandle<Summary>) {
    let memory = ThreadMemory::new();
    let (events, shared, storage) = (memory.clone(), memory.clone(), storage.clone());
    let worker = spawn(move || {
        let options = Options {
            write_later: true,
            listener: Some(Box::new(move |event: Event| deliver(&events, &event))),
            now: START,
            ..Options::default()
        };
        let files = now(open_volume(&storage, "test", options)).unwrap();
        let server = VolumeServer::new(files, shared);
        server.run().unwrap();
        server.files().check().unwrap()
    });
    (memory, worker)
}

fn connect(memory: &ThreadMemory) -> VolumeClient<ThreadMemory> {
    VolumeClient::connect(memory.clone()).unwrap()
}

fn create(fs: &dyn FileSystem, directory: Node, name: &str, content: &str) -> Node {
    let node = fs.create(directory, name.as_bytes(), New::File, OWNER, 1).unwrap();
    fs.write(node, Position::At(0), &mut content.as_bytes(), 1).unwrap();
    node
}

fn read(fs: &dyn FileSystem, node: Node) -> String {
    let mut out = Vec::new();
    wci_testing::read_file(fs, node, &mut vec![0; 100_000], &mut |data| out.extend(data)).unwrap();
    String::from_utf8(out).unwrap()
}

#[test]
fn a_container_sees_the_same_as_without_a_worker_in_between() {
    for seed in 0..6 {
        let (memory, worker) = start(&Memory::default());
        let client = connect(&memory);
        let model = Model(State::new().into());
        let mut random = Random::new(seed);
        for time in 1..=600 {
            let state = model.0.lock().unwrap().clone();
            let operation = simple_operation(&state, &mut random, time);
            let expected = perform(&model, &operation, time);
            assert_eq!(perform(&client, &operation, time), expected, "seed {seed}, {operation:?}");
        }
        let mut found = State::copy(&client);
        let mut expected = model.0.lock().unwrap().clone();
        expected.forget_uses();
        found.files.values_mut().for_each(|file| file.attributes.blocks = 0);
        expected.files.values_mut().for_each(|file| file.attributes.blocks = 0);
        assert!(found.files == expected.files, "seed {seed}");
        client.disconnect(client.number()).unwrap();
        client.stop_worker().unwrap();
        assert_eq!(worker.join().unwrap().nameless, 0);
        assert_eq!(client.attributes(ROOT), Err(Error::IO));
    }
}

#[test]
fn containers_see_each_others_changes_at_once() {
    let (memory, worker) = start(&Memory::default());
    let (one, two) = (connect(&memory), connect(&memory));
    let file = create(&one, ROOT, "file", "from one");
    let (same, _) = two.lookup(ROOT, b"file").unwrap();
    assert_eq!((same, read(&two, same)), (file, "from one".into()));
    two.write(same, Position::End, &mut &b", and from two"[..], 2).unwrap();
    assert_eq!(read(&one, file), "from one, and from two");

    // What one of them removes stays usable for the other one.
    one.remove(ROOT, b"file", false, 3).unwrap();
    one.release(file);
    assert_eq!(two.lookup(ROOT, b"file"), Err(Error::NOT_FOUND));
    assert_eq!(two.attributes(same).unwrap().links, 0);
    assert_eq!(read(&two, same), "from one, and from two");
    two.release(same);
    assert_eq!(two.attributes(same), Err(Error::STALE));
    two.stop_worker().unwrap();
    assert_eq!(worker.join().unwrap(), Summary { changed: 1, ..Summary::default() });
}

/// Many threads in several containers do everything at once.
#[test]
fn nothing_gets_lost_when_everybody_writes_at_once() {
    const CONTAINERS: usize = 4;
    const THREADS: usize = 3;
    const ROUNDS: usize = 60;
    let storage = Memory::default();
    let (memory, worker) = start(&storage);
    let setup = connect(&memory);
    let log = create(&setup, ROOT, "log", "");
    let current = create(&setup, ROOT, "current", "version 0 of nobody\n");
    let long = |who: &str| format!("{who} ").repeat(12_000);

    std::thread::scope(|scope| {
        for container in 0..CONTAINERS {
            let client = connect(&memory);
            let long = &long;
            scope.spawn(move || {
                let client = &client;
                std::thread::scope(|scope| {
                    for thread in 0..THREADS {
                        scope.spawn(move || {
                            let who = format!("{container}-{thread}");
                            let directory = client
                                .create(ROOT, who.as_bytes(), New::Directory, OWNER, 1)
                                .unwrap();
                            for round in 0..ROUNDS {
                                // Everybody appends to the same file.
                                let line = format!("{who} {round}\n");
                                client.write(log, Position::End, &mut line.as_bytes(), 1).unwrap();
                                if round % 20 == 0 {
                                    // More than fits into one request.
                                    let text = long(&who);
                                    assert!(text.len() > 40_000);
                                    let text = format!("{text}\n");
                                    client
                                        .write(log, Position::End, &mut text.as_bytes(), 1)
                                        .unwrap();
                                }
                                // Everybody replaces the same file. There is always a complete one.
                                let version = format!("version {round} of {who}\n");
                                let node = create(client, directory, "new", &version);
                                client.release(node);
                                client.rename(directory, b"new", ROOT, b"current", 1).unwrap();
                                let (node, _) = client.lookup(ROOT, b"current").unwrap();
                                let text = read(client, node);
                                assert!(
                                    text.starts_with("version ") && text.ends_with('\n'),
                                    "{text}"
                                );
                                client.release(node);
                                // And has some files that nobody else touches.
                                let name = format!("{}", round % 7);
                                let _ = client.remove(directory, name.as_bytes(), false, 1);
                                let node = create(client, directory, &name, &version.repeat(round));
                                assert_eq!(read(client, node), version.repeat(round));
                                client.release(node);
                            }
                            client.release(directory);
                        });
                    }
                });
                client.disconnect(client.number()).unwrap();
            });
        }
    });

    // Every line is complete, and nothing is missing.
    let text = read(&setup, log);
    let mut expected = BTreeSet::new();
    for container in 0..CONTAINERS {
        for thread in 0..THREADS {
            let who = format!("{container}-{thread}");
            expected.extend((0..ROUNDS).map(|round| format!("{who} {round}")));
            expected.insert(long(&who));
        }
    }
    assert_eq!(text.lines().count(), CONTAINERS * THREADS * (ROUNDS + ROUNDS.div_ceil(20)));
    assert_eq!(text.lines().map(String::from).collect::<BTreeSet<_>>(), expected);
    setup.release(log);
    setup.release(current);
    setup.stop_worker().unwrap();
    let summary = worker.join().unwrap();
    assert_eq!(summary.nameless, 0);

    // All of it is still there after a restart.
    let files = now(open_volume(&storage, "test", Options::default())).unwrap();
    assert_eq!(files.check().unwrap(), Summary { nameless: 0, ..summary });
    let (log, _) = files.lookup(ROOT, b"log").unwrap();
    assert_eq!(read(&files, log), text);
}

#[test]
fn a_container_that_was_killed_leaves_nothing_behind() {
    let (memory, worker) = start(&Memory::default());
    let (killed, other) = (connect(&memory), connect(&memory));
    let file = create(&killed, ROOT, "file", "data");
    killed.watch(file, 7).unwrap();
    killed.remove(ROOT, b"file", false, 1).unwrap();
    assert_eq!(other.attributes(file).unwrap().links, 0);
    other.disconnect(killed.number()).unwrap();
    assert_eq!(other.attributes(file), Err(Error::STALE));
    // Its number is free again, and its slots, too.
    let next = connect(&memory);
    assert_eq!(next.number(), killed.number());
    assert_eq!(next.next_event(), None);
    for _ in 0..300 {
        next.attributes(ROOT).unwrap();
    }
    next.stop_worker().unwrap();
    assert_eq!(worker.join().unwrap().nameless, 0);
}

/// What `inotify` would report on Linux, apart from opening and closing.
#[test]
fn containers_hear_about_changes_of_others() {
    let (memory, worker) = start(&Memory::default());
    let (watcher, other) = (connect(&memory), connect(&memory));
    let directory = other.create(ROOT, b"src", New::Directory, OWNER, 1).unwrap();
    let old = create(&other, directory, "old", "");
    watcher.watch(directory, 1).unwrap();
    watcher.watch(old, 2).unwrap();

    let events = || {
        let mut events = Vec::new();
        while let Some(incoming) = watcher.next_event() {
            let event = incoming.event();
            let name = String::from_utf8(event.name.to_vec()).unwrap();
            events.push((event.watch, event.what, name, event.is_directory));
        }
        events
    };
    let event = |watch, what, name: &str| (watch, what, name.to_string(), false);

    other.write(old, Position::At(0), &mut &b"x"[..], 2).unwrap();
    assert_eq!(events(), [event(1, What::Written, "old"), event(2, What::Written, "")]);

    let node = create(&other, directory, "new", "text");
    let expected = [event(1, What::Created, "new"), event(1, What::Written, "new")];
    assert_eq!(events(), expected);

    let changes = Changes { permissions: Some(0o600), changed: Some(3), ..Changes::default() };
    other.set_attributes(node, &changes).unwrap();
    assert_eq!(events(), [event(1, What::Attributes, "new")]);
    // Reading a file changes a time, but that is not worth an event.
    other.set_attributes(node, &Changes { read: Some(4), ..Changes::default() }).unwrap();
    assert_eq!(events(), []);

    // Editors often save a file like this.
    other.rename(directory, b"new", directory, b"old", 5).unwrap();
    let mut cookies = Vec::new();
    let mut renamed = Vec::new();
    while let Some(incoming) = watcher.next_event() {
        cookies.push(incoming.cookie);
        renamed.push((incoming.watch, incoming.what));
    }
    let expected = [(1, What::MovedFrom), (1, What::MovedTo), (2, What::Attributes)];
    assert_eq!(renamed, expected);
    assert!(cookies[0] > 0 && cookies[0] == cookies[1] && cookies[2] == 0);

    // The old file is gone once nobody uses it any more.
    other.release(old);
    other.attributes(ROOT).unwrap();
    assert_eq!(events(), [event(2, What::SelfRemoved, "")]);

    other.create(directory, b"sub", New::Directory, OWNER, 6).unwrap();
    assert_eq!(events(), [(1, What::Created, "sub".into(), true)]);
    other.link(node, ROOT, b"link", 7).unwrap();
    other.write(node, Position::End, &mut &b"more"[..], 8).unwrap();
    assert_eq!(events(), [event(1, What::Written, "old")]);
    other.remove(directory, b"old", false, 9).unwrap();
    assert_eq!(events(), [event(1, What::Removed, "old")]);
    other.write(node, Position::End, &mut &b"not here any more"[..], 10).unwrap();
    assert_eq!(events(), []);

    // If there are too many at once, the watcher learns that it has missed some.
    for index in 0..100 {
        create(&other, directory, &format!("{index}"), "");
    }
    assert_eq!(events().len(), 64);
    assert!(watcher.has_lost_events());
    assert!(!watcher.has_lost_events());
    watcher.stop_watching(directory, 1);
    create(&other, directory, "last", "");
    assert_eq!(events(), []);
    other.stop_worker().unwrap();
    worker.join().unwrap();
}

/// A file can have names in several directories, and each of them can be watched or not.
#[test]
fn only_watched_directories_hear_about_their_files() {
    let (memory, worker) = start(&Memory::default());
    let (watcher, other) = (connect(&memory), connect(&memory));
    let [one, two] = ["one", "two"]
        .map(|name| other.create(ROOT, name.as_bytes(), New::Directory, OWNER, 1).unwrap());
    let file = create(&other, one, "file", "");
    other.link(file, one, b"same", 2).unwrap();
    other.link(file, two, b"file", 2).unwrap();
    let write = || {
        other.write(file, Position::End, &mut &b"x"[..], 3).unwrap();
        let mut heard = BTreeSet::new();
        while let Some(incoming) = watcher.next_event() {
            let event = incoming.event();
            assert_eq!(event.what, What::Written);
            heard.insert((event.watch, String::from_utf8(event.name.to_vec()).unwrap()));
        }
        heard
    };
    let names = |list: &[(u32, &str)]| -> BTreeSet<(u32, String)> {
        list.iter().map(|&(watch, name)| (watch, name.to_string())).collect()
    };
    assert_eq!(write(), names(&[]));
    watcher.watch(one, 1).unwrap();
    assert_eq!(write(), names(&[(1, "file"), (1, "same")]));
    watcher.watch(two, 2).unwrap();
    watcher.watch(two, 3).unwrap();
    assert_eq!(write(), names(&[(1, "file"), (1, "same"), (2, "file"), (3, "file")]));
    other.remove(one, b"file", false, 4).unwrap();
    watcher.next_event().unwrap();
    assert_eq!(write(), names(&[(1, "same"), (2, "file"), (3, "file")]));
    watcher.stop_watching(two, 2);
    assert_eq!(write(), names(&[(1, "same"), (3, "file")]));
    watcher.stop_watching(one, 1);
    assert_eq!(write(), names(&[(3, "file")]));
    watcher.watch(one, 4).unwrap();
    watcher.stop_watching(two, 3);
    assert_eq!(write(), names(&[(4, "same")]));
    watcher.stop_watching(one, 4);
    assert_eq!(write(), names(&[]));
    other.stop_worker().unwrap();
    worker.join().unwrap();
}

/// The directories in which a name has changed.
#[derive(Clone, Default)]
struct Directories(Arc<Mutex<BTreeSet<Node>>>);

impl Listener for Directories {
    fn report(&self, event: Event) {
        panic!("nobody watches this: {event:?}");
    }

    fn changed(&self, directory: Node) {
        self.0.lock().unwrap().insert(directory);
    }
}

#[test]
fn says_which_directories_change_also_if_nobody_watches_them() {
    let directories = Directories::default();
    let options = Options { listener: Some(Box::new(directories.clone())), ..Options::default() };
    let fs = now(open_volume(&Memory::default(), "test", options)).unwrap();
    let changed = || std::mem::take(&mut *directories.0.lock().unwrap());
    let [one, two] = ["one", "two"]
        .map(|name| fs.create(ROOT, name.as_bytes(), New::Directory, OWNER, 1).unwrap());
    assert_eq!(changed(), BTreeSet::from([ROOT]));
    let file = create(&fs, one, "file", "text");
    assert_eq!(changed(), BTreeSet::from([one]));
    fs.link(file, two, b"link", 2).unwrap();
    assert_eq!(changed(), BTreeSet::from([two]));
    fs.rename(one, b"file", ROOT, b"file", 3).unwrap();
    assert_eq!(changed(), BTreeSet::from([ROOT, one]));
    fs.remove(two, b"link", false, 4).unwrap();
    assert_eq!(changed(), BTreeSet::from([two]));
    // A write does not know the names of the file, so whoever writes says it.
    fs.write(file, Position::At(0), &mut &b"other"[..], 5).unwrap();
    assert_eq!(changed(), BTreeSet::new());
}

/// What a volume says about watches.
#[derive(Clone, Default)]
struct Watched(Arc<Mutex<Vec<(u32, &'static str)>>>);

impl Listener for Watched {
    fn report(&self, event: Event) {
        let what = if event.what == What::SelfRemoved { "over" } else { "changed" };
        self.0.lock().unwrap().push((event.watch, what));
    }

    fn lost(&self, watch: u32) {
        self.0.lock().unwrap().push((watch, "lost"));
    }
}

/// The memory of the whole machine is one from before, but the files of this volume are not.
#[test]
fn a_volume_goes_on_with_what_is_in_its_stores() {
    let storage = Memory::default();
    let watched = Watched::default();
    let options = |now| Options {
        now,
        write_later: true,
        listener: Some(Box::new(watched.clone())),
        first_node: Some(1000),
        ..Options::default()
    };
    let before = now(open_volume(&storage, "test", options(1))).unwrap();
    let directory = before.create(ROOT, b"directory", New::Directory, OWNER, 1).unwrap();
    let [kept, gone] = ["kept", "gone"].map(|name| create(&before, directory, name, "from before"));
    let left = create(&before, ROOT, "left", "from before");
    // Somebody is in a directory that was removed. That is a use of the one above too.
    let above = before.create(ROOT, b"above", New::Directory, OWNER, 1).unwrap();
    let removed = before.create(above, b"removed", New::Directory, OWNER, 1).unwrap();
    before.remove(above, b"removed", true, 1).unwrap();
    assert_eq!(directory, 1000);
    for (watch, node) in [(1, directory), (2, kept), (3, gone)] {
        before.watch(node, watch).unwrap();
    }
    before.sync_all().unwrap();
    // This is only in memory, and does not count any more.
    before.write(kept, Position::At(0), &mut &b"never written"[..], 2).unwrap();
    create(&before, ROOT, "nobody saw this", "");
    watched.0.lock().unwrap().clear();

    let after = now(open_volume(&storage, "test", options(2))).unwrap();
    after.remove(directory, b"gone", false, 3).unwrap();
    after.write(kept, Position::At(0), &mut "new ".repeat(20_000).as_bytes(), 3).unwrap();
    let new = create(&after, directory, "new", "from later");
    after.sync_all().unwrap();
    drop(after);

    before.read_again(options(3)).unwrap();
    assert_eq!(read(&before, kept), "new ".repeat(20_000));
    assert_eq!(before.lookup(directory, b"new").map(|(node, _)| node), Ok(new));
    assert_eq!(before.lookup(ROOT, b"nobody saw this"), Err(Error::NOT_FOUND));
    assert_eq!(read(&before, left), "from before");
    let mut events = std::mem::take(&mut *watched.0.lock().unwrap());
    events.sort();
    assert_eq!(events, [(1, "lost"), (2, "lost"), (3, "over")]);

    // Whoever still has the other one open gets errors, also after its number would be free.
    let other = create(&before, directory, "gone", "another file");
    assert!(other != gone);
    assert_eq!(before.attributes(gone), Err(Error::STALE));
    assert_eq!(before.write(gone, Position::End, &mut &b"text"[..], 4), Err(Error::STALE));
    assert_eq!(before.read(gone, 0, &mut &mut [0; 10][..]), Err(Error::STALE));
    before.release(gone);
    before.release(removed);
    before.remove(ROOT, b"above", true, 4).unwrap();
    assert!(before.attributes(above).is_ok());
    before.release(above);
    assert_eq!(before.attributes(above), Err(Error::STALE));
    // The rest is in use as before: a file without a name stays until nobody needs it.
    before.remove(directory, b"kept", false, 4).unwrap();
    before.write(kept, Position::At(0), &mut &b"old"[..], 4).unwrap();
    assert_eq!(before.attributes(kept).unwrap().links, 0);
    before.release(kept);
    assert_eq!(before.attributes(kept), Err(Error::STALE));
    before.sync_all().unwrap();
    assert_eq!(before.check().unwrap().nameless, 0);
}

#[test]
fn a_thread_can_sleep_until_something_happens() {
    let (memory, worker) = start(&Memory::default());
    let (watcher, other) = (connect(&memory), connect(&memory));
    watcher.watch(ROOT, 3).unwrap();
    let seen = Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        scope.spawn(|| {
            while seen.lock().unwrap().len() < 20 {
                watcher.wait_for_event(None);
                while let Some(event) = watcher.next_event() {
                    seen.lock()
                        .unwrap()
                        .push(String::from_utf8(event.event().name.to_vec()).unwrap());
                }
            }
        });
        for index in 0..20 {
            other.create(ROOT, format!("{index}").as_bytes(), New::Pipe, OWNER, 1).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(index % 3));
        }
    });
    let expected: Vec<String> = (0..20).map(|index| index.to_string()).collect();
    assert_eq!(seen.into_inner().unwrap(), expected);
    other.stop_worker().unwrap();
    worker.join().unwrap();
}
