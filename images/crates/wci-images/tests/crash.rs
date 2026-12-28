//! What is left after a crash at any moment. This tries every moment between two writes, and also
//! moments in the middle of a write. It does so with and without a page cache in between.

mod common;
use common::cached::{CachedDisk, Setup};
use common::disk::{Contents, Disk, Event, after_power_failure, apply, apply_beginning};
use common::{Tar, now, stack_in};
use std::cell::Cell;
use std::marker::PhantomData;
use std::ops::Range;
use wci_files::file_system::{Changes, FileSystem, New, Node, Owner, Position, Time};
use wci_files::{Limits, Options, ROOT};
use wci_images::{Digest, StoredFiles, open_container, open_volume};
use wci_testing::kill::{self, explain, values};
use wci_testing::model::{START, State};
use wci_testing::random::{Operation, Random, operation, perform};

/// Set `SEEDS` to try more than usual. Then use `--release`.
fn seeds(first: u64) -> Range<u64> {
    let count = std::env::var("SEEDS").map_or(12, |count| count.parse().unwrap());
    first..first + count
}

/// A file system that has done some random operations, and everything that happened meanwhile.
struct History<S> {
    setup: PhantomData<S>,
    image: Option<Digest>,
    write_later: bool,
    /// The stores before the first operation.
    before: Contents,
    events: Vec<Event>,
    /// What the files looked like after each operation. The first one is from before all of them.
    states: Vec<State>,
    /// How many events there were after each operation.
    ends: Vec<usize>,
    /// After which operations everything was made safe.
    syncs: Vec<usize>,
    /// Which bytes were written: by which operation, to which file, and where.
    writes: Vec<(usize, Node, Range<usize>)>,
    /// What was done, for error messages.
    operations: Vec<String>,
}

fn open<S: Setup>(storage: &S, image: &Option<Digest>, write_later: bool) -> StoredFiles<S::Store> {
    // The clock goes on, also when there was a crash.
    thread_local!(static CLOCK: Cell<Time> = const { Cell::new(START) });
    let time = CLOCK.replace(CLOCK.get() + 1);
    // So small that there is a snapshot every few operations.
    let limits = Limits { journal: 3000, held: 5, freed: 4, unused: 8 * 1024 };
    let options = Options { write_later, limits, now: time, ..Options::default() };
    let opened = now(async {
        match image {
            Some(image) => open_container(storage, "test", image, options).await,
            None => open_volume(storage, "test", options).await,
        }
    });
    opened.unwrap_or_else(|error| panic!("cannot be opened: {error}"))
}

fn record<S: Setup>(
    disk: Disk,
    image: Option<Digest>,
    write_later: bool,
    random: &mut Random,
    operations: i64,
) -> History<S> {
    let storage = S::new(&disk);
    let real = open(&storage, &image, write_later);
    disk.take_log();
    let (model, start) = kill::start(&real);
    let mut history = History {
        setup: PhantomData,
        image,
        write_later,
        before: disk.contents(),
        events: Vec::new(),
        states: vec![model.0.lock().unwrap().clone()],
        ends: vec![0],
        syncs: vec![0],
        writes: Vec::new(),
        operations: vec!["start".into()],
    };
    for time in start + 1..=start + operations {
        let state = history.states.last().unwrap();
        let operation = operation(state, random, time);
        let written = match &operation {
            Operation::Write { node, position, data } => {
                let start = match position {
                    Position::At(position) => *position as usize,
                    Position::End => state.files[node].attributes.size as usize,
                };
                Some((*node, start..start + data.len()))
            }
            Operation::Replace { node, data } => Some((*node, 0..data.len())),
            // It overwrites the ends with zeros.
            Operation::Punch { node, start, end } => Some((*node, *start as usize..*end as usize)),
            _ => None,
        };
        let number = history.states.len();
        history.writes.extend(written.map(|(node, range)| (number, node, range)));
        let actual = perform(&real, &operation, time);
        assert_eq!(actual, perform(&model, &operation, time), "{operation:?}");
        let syncs = random.below(15) == 0;
        if syncs {
            real.sync_all().unwrap();
        } else if write_later && random.below(10) == 0 {
            real.write_out().unwrap();
        } else if random.below(8) == 0 {
            // This also moves blocks to the front.
            assert!(real.sync_soon());
        }
        storage.advance(random);
        history.events.extend(disk.take_log());
        history
            .operations
            .push(format!("{operation:?} {actual} {}", if syncs { "SYNC" } else { "" }));
        history.states.push(model.0.lock().unwrap().clone());
        history.ends.push(history.events.len());
        if syncs {
            history.syncs.push(history.states.len() - 1);
        }
    }
    history
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Crash {
    /// Chrome was killed. Everything that was written is there.
    Kill,
    PowerFailure,
}

impl<S: Setup> History<S> {
    /// Opens what is left, and checks that it is a state that the files were in. This many events are
    /// complete. If `has_more`, the next one has begun.
    fn check(
        &self,
        contents: Contents,
        events: usize,
        has_more: bool,
        crash: Crash,
        random: &mut Random,
    ) {
        // The last operation that was complete, the last one that began, and the last one that must
        // not be lost.
        let complete = self.ends.partition_point(|&end| end <= events) - 1;
        let latest = complete + usize::from(has_more || events > self.ends[complete]);
        let earliest = match crash {
            Crash::Kill if !self.write_later && !S::IS_LATE => complete,
            _ => *self.syncs.iter().rfind(|&&sync| sync <= complete).unwrap(),
        };
        let when = format!("{crash:?} after event {events}, operations {earliest} to {latest}");
        let disk = Disk::new(contents);
        let real = open(&S::new(&disk), &self.image, self.write_later);
        real.check().unwrap_or_else(|why| panic!("{when}: {why:?}"));

        let found = State::copy(&real);
        let mut problems = Vec::new();
        let is_explained = (earliest..=latest).rev().any(|index| {
            let explained = self.explain(&found, earliest, index, latest, crash);
            explained.map_err(|why| problems.push(why)).is_ok()
        });
        if !is_explained {
            let first = earliest.saturating_sub(5);
            let operations: Vec<String> = (self.operations[first..=latest].iter())
                .zip(first..)
                .map(|(operation, index)| format!("{index}: {operation} at {}", self.ends[index]))
                .collect();
            panic!(
                "{when}: this is none of the states that the files were in: {problems:#?}\n\
                 The operations, and after how many events they were finished: {operations:#?}"
            )
        }

        // It has to go on working from here, also after another crash.
        if random.below(20) == 0 {
            drop(real);
            let more: Self = record(disk, self.image, self.write_later, random, 25);
            for _ in 0..3 {
                let events = random.below(more.events.len() as u64 + 1) as usize;
                let mut contents = more.before.clone();
                more.events[..events].iter().for_each(|event| apply(&mut contents, event));
                more.check(contents, events, false, Crash::Kill, random);
            }
        }
    }

    /// Whether these are the files after a certain operation. Later ones can have left traces.
    fn explain(
        &self,
        found: &State,
        earliest: usize,
        index: usize,
        latest: usize,
        crash: Crash,
    ) -> Result<(), String> {
        let states: Vec<&State> = self.states[index..=latest].iter().collect();
        let all: Vec<&State> = self.states[earliest..=latest].iter().collect();
        // Data that was not flushed when the power failed can be anything. But if a byte has not
        // changed since the last flush, and was not written either, it must be intact.
        let is_open = |node: Node, at: usize| {
            let mut values = values(&all, node, at);
            let first = values.next();
            let count = 1 + values.by_ref().take_while(|value| Some(*value) == first).count();
            let is_new = |operation: usize| operation > earliest && operation <= latest;
            let is_written = self.writes.iter().any(|(operation, written, range)| {
                is_new(*operation) && *written == node && range.contains(&at)
            });
            crash == Crash::PowerFailure && (first.is_none() || count < all.len() || is_written)
        };
        explain(found, &states, &is_open).map_err(|why| format!("{index}: {why}"))
    }
}

fn example() -> Vec<Tar> {
    let big = "0123456789abcdef".repeat(700);
    vec![
        Tar::new()
            .directory("dir", 0o755)
            .file("dir/a", "from the image")
            .file("dir/file", &big)
            .hard_link("b", "dir/file")
            .directory("dir/dir", 0o700)
            .file("dir/dir/e", "deep"),
    ]
}

fn try_all_moments<S: Setup>(seed: u64, with_image: bool) {
    println!("seed {seed}");
    let mut random = Random::new(seed);
    let (disk, image) = match with_image {
        true => {
            let (disk, image) = stack_in(Disk::default(), example());
            (disk, Some(image))
        }
        false => (Disk::default(), None),
    };
    let history: History<S> = record(disk, image, seed.is_multiple_of(2), &mut random, 150);

    let mut contents = history.before.clone();
    for events in 0..=history.events.len() {
        history.check(contents.clone(), events, false, Crash::Kill, &mut random);
        let done = &history.events[..events];
        let left = after_power_failure(&history.before, done, &mut random);
        history.check(left, events, false, Crash::PowerFailure, &mut random);
        if let Some(event) = history.events.get(events) {
            let mut partly = contents.clone();
            apply_beginning(&mut partly, event, &mut random);
            history.check(partly, events, true, Crash::Kill, &mut random);
            apply(&mut contents, event);
        }
    }
}

#[test]
fn a_volume_survives_a_crash_at_any_moment() {
    seeds(0).for_each(|seed| try_all_moments::<Disk>(seed, false));
}

#[test]
fn a_container_survives_a_crash_at_any_moment() {
    seeds(10_000).for_each(|seed| try_all_moments::<Disk>(seed, true));
}

#[test]
fn a_volume_with_a_cache_survives_a_crash_at_any_moment() {
    seeds(20_000).for_each(|seed| try_all_moments::<CachedDisk>(seed, false));
}

#[test]
fn a_container_with_a_cache_survives_a_crash_at_any_moment() {
    seeds(30_000).for_each(|seed| try_all_moments::<CachedDisk>(seed, true));
}

#[test]
fn a_lost_record_does_not_bring_back_the_next_one() {
    let disk = Disk::default();
    let owner = Owner { permissions: 0o600, owner: 0, group: 0 };
    let files = open(&disk, &None, false);
    let node = files.create(ROOT, b"file", New::File, owner, 5).unwrap();
    files.remove(ROOT, b"file", false, 6).unwrap();
    files.sync_all().unwrap();
    let mut contents = disk.contents();
    disk.take_log();
    files.release(node);
    let changes = Changes { permissions: Some(0o700), changed: Some(7), ..Changes::default() };
    files.set_attributes(ROOT, &changes).unwrap();
    drop(files);

    // The power failed when only the second record had reached the disk.
    let events = disk.take_log();
    let [Event::Write { .. }, last @ Event::Write { .. }] = &events[..] else {
        panic!("these are not two records: {events:?}")
    };
    apply(&mut contents, last);
    let disk = Disk::new(contents);
    // Opening them releases the file once more. That must not be the same record as the lost one.
    for _ in 0..3 {
        let files = open(&disk, &None, false);
        assert_eq!(files.attributes(ROOT).unwrap().permissions, 0o755);
        assert_eq!(files.check().unwrap().nameless, 0);
    }
}

/// A snapshot takes the place of records that nobody has written yet. So a sync has to wait for it,
/// even if nothing else has happened since then.
#[test]
fn a_sync_makes_a_snapshot_safe() {
    let disk = Disk::default();
    let files = open(&CachedDisk::new(&disk), &None, true);
    files.sync_all().unwrap();
    disk.take_log();
    let before = disk.contents();
    let (mut events, mut random) = (Vec::new(), Random::new(1));
    for time in START..START + 300 {
        let changes = Changes { changed: Some(time), ..Changes::default() };
        files.set_attributes(ROOT, &changes).unwrap();
        files.sync_all().unwrap();
        events.extend(disk.take_log());
        let left = Disk::new(after_power_failure(&before, &events, &mut random));
        let found = open(&left, &None, false).attributes(ROOT).unwrap().changed;
        assert_eq!(found, time, "the power fails after {} events", events.len());
    }
}
