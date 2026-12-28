//! Damages the index of files in many ways, and looks at what can still be read. Nothing may crash,
//! and what is found has to be right.

mod common;
use common::disk::{Contents, Disk, after_power_failure};
use common::{Tar, now, stack_in};
use std::collections::BTreeMap;
use std::ops::Range;
use std::sync::Arc;
use wci_files::file_system::{Attributes, Kind, Node, Owner, Position};
use wci_files::{Limits, Loss, OpenError, Options, Rescued, Stores};
use wci_images::{Access, Digest, Storage, StoredFiles, open as open_image};
use wci_testing::kill::{self, explain};
use wci_testing::model::{Content, ModelFile, START, State};
use wci_testing::random::{Operation, Random, operation, perform};

/// Set `SEEDS` to try more than usual. Then use `--release`.
fn seeds() -> Range<u64> {
    let count = std::env::var("SEEDS").map_or(100, |count| count.parse().unwrap());
    1..1 + count
}

type Files = StoredFiles<<Disk as Storage>::Store>;

fn stores(disk: &Disk) -> Stores<<Disk as Storage>::Store> {
    let open = |name| now(disk.open(name, Access::Write)).unwrap();
    Stores { data: open("data"), index: open("index") }
}

fn options(disk: &Disk, image: &Option<Digest>) -> Options<<Disk as Storage>::Store> {
    let image = image.map(|image| Arc::new(now(open_image(disk, &image)).unwrap()));
    // There is a snapshot every few dozen operations.
    let limits = Limits { journal: 20_000, held: 20, freed: 40, unused: 8 * 1024 };
    Options { image, limits, now: START, ..Options::default() }
}

/// What a file system looked like after each of some random operations, and what is on the disk after
/// the last one.
struct History {
    image: Option<Digest>,
    states: Vec<State>,
    contents: Contents,
    /// When the first operation was one `step` away.
    start: i64,
    step: i64,
}

fn record(random: &mut Random, operations: i64) -> History {
    record_slowly(random, operations, 1, None)
}

/// With this many nanoseconds between the operations. Without `limits`, there are many snapshots.
fn record_slowly(
    random: &mut Random,
    operations: i64,
    step: i64,
    limits: Option<Limits>,
) -> History {
    let layer = Tar::new().directory("etc", 0o755).file("etc/hosts", "127.0.0.1").file("a", "A");
    let (disk, image) = match random.below(3) {
        0 => {
            let (disk, image) = stack_in(Disk::default(), vec![layer]);
            (disk, Some(image))
        }
        _ => (Disk::default(), None),
    };
    let mut options = options(&disk, &image);
    options.limits = limits.unwrap_or(options.limits);
    let files: Files = Files::open(stores(&disk), options).unwrap();
    let (model, start) = kill::start(&files);
    let mut states = vec![model.0.lock().unwrap().clone()];
    for time in (1..=operations).map(|count| start + count * step) {
        let operation = operation(states.last().unwrap(), random, time);
        let result = perform(&files, &operation, time);
        assert_eq!(result, perform(&model, &operation, time), "{operation:?}");
        states.push(model.0.lock().unwrap().clone());
    }
    files.sync_all().unwrap();
    History { image, states, contents: disk.contents(), start, step }
}

/// Something that must not happen to an index.
fn damage(index: &mut Vec<u8>, random: &mut Random) -> String {
    if index.is_empty() {
        return "nothing is left".into();
    }
    // Most of it is empty.
    let used = index.iter().rposition(|byte| *byte != 0).unwrap_or(0) as u64 + 1;
    let start = random.below(used) as usize;
    let len = *random.pick(&[1, 8, 512, 4096, 9000]);
    let range = start..(start + len).min(index.len());
    match random.below(5) {
        0 => {
            index[start] ^= 1 << random.below(8);
            return format!("another bit at {start}");
        }
        1 => index[range.clone()].fill(0),
        2 => index[range.clone()].fill_with(|| random.next() as u8),
        3 => {
            let other = random.below(used) as usize;
            index.copy_within(other..(other + range.len()).min(used as usize), start);
        }
        _ => {
            index.truncate(start);
            return format!("nothing from {start} on");
        }
    }
    format!("{range:?} is different")
}

fn rescue(history: &History, contents: Contents) -> Result<(State, Rescued), OpenError> {
    let disk = Disk::new(contents);
    let (files, rescued) = Files::rescue(stores(&disk), options(&disk, &history.image))?;
    files.check().unwrap();
    let state = State::copy(&files);
    drop(files);
    // From now on, it can be opened as usual, and it can change.
    let files: Files = Files::open(stores(&disk), options(&disk, &history.image)).unwrap();
    assert!(
        files.check().is_ok() && explain(&State::copy(&files), &[&state], &|_, _| false).is_ok()
    );
    let more = Operation::Create {
        directory: files_root(&state),
        name: b"new".to_vec(),
        what: 0,
        owner: Owner { permissions: 0o644, owner: 0, group: 0 },
    };
    assert_eq!(perform(&files, &more, rescued.until + 1).contains("Err"), has_new(&state));
    files.sync_all().unwrap();
    files.check().unwrap();
    Ok((state, rescued))
}

fn files_root(state: &State) -> Node {
    *state.files.keys().next().unwrap()
}

fn has_new(state: &State) -> bool {
    let Content::Entries { entries, .. } = &state.files[&files_root(state)].content else {
        panic!()
    };
    entries.contains_key(&b"new"[..])
}

/// Files of a state that are no longer the same at the end. Others can have their blocks by then.
fn changed_later<'a>(state: &'a State, last: &'a State) -> impl Fn(Node, usize) -> bool + 'a {
    |node, _| last.files.get(&node).is_none_or(|file| *file != state.files[&node])
}

#[test]
fn finds_a_state_from_before_the_damage() {
    let (mut fine, mut older, mut pieces, mut nothing) = (0, 0, 0, 0);
    for seed in seeds() {
        let mut random = Random::new(seed);
        let history = record(&mut random, 300);
        let last = history.states.last().unwrap();
        for _ in 0..20 {
            let mut contents = history.contents.clone();
            let index = contents.get_mut("index").unwrap();
            let what: Vec<_> = (0..1 + random.below(3) * random.below(4))
                .map(|_| damage(index, &mut random))
                .collect();
            let when = format!("seed {seed}, {what:?}");

            let disk = Disk::new(contents.clone());
            match Files::open(stores(&disk), options(&disk, &history.image)) as Result<Files, _> {
                Ok(files) => {
                    // The changes behind the damage are as if they had never been written.
                    files.check().unwrap_or_else(|why| panic!("{when}: {why:?}"));
                    fine += 1;
                    continue;
                }
                Err(OpenError::Damaged(_)) => {}
                Err(error) => panic!("{when}: {error:?}"),
            }
            let (found, rescued) = match rescue(&history, contents) {
                Ok(found) => found,
                Err(OpenError::Damaged(_)) => {
                    nothing += 1;
                    continue;
                }
                Err(error) => panic!("{when}: {error:?}"),
            };
            if !rescued.is_complete {
                pieces += 1;
                check_pieces(&history, &found, &when);
                continue;
            }
            older += 1;
            let is_right = history.states.iter().enumerate().rev().any(|(at, state)| {
                let states: Vec<&State> = history.states[at..].iter().collect();
                explain(&found, &states, &changed_later(state, last)).is_ok()
            });
            assert!(is_right, "{when}: this is none of the states that the files were in");
        }
    }
    println!("{fine} opened, {older} are as they were before, {pieces} in pieces, {nothing} lost");
    assert!(older > 20 && pieces > 3, "This has not tried enough");
}

/// Every file was there at some time, with this name and this owner. If nothing has changed it since,
/// it has its data, or zeros.
fn check_pieces(history: &History, found: &State, when: &str) {
    let last = history.states.last().unwrap();
    let mut names: BTreeMap<Node, Vec<&[u8]>> = BTreeMap::new();
    for file in found.files.values() {
        let Content::Entries { entries, .. } = &file.content else { continue };
        for (name, node) in entries {
            names.entry(*node).or_default().push(name);
        }
    }
    for (node, file) in &found.files {
        let known = history.states.iter().filter_map(|state| state.files.get(node));
        let kinds: Vec<Kind> = known.map(|file| file.attributes.kind).collect();
        // It can have a number that a lost file had.
        if names.get(node).is_some_and(|names| names[..] == [b"lost+found"]) {
            continue;
        }
        assert!(kinds.contains(&file.attributes.kind), "{when}: where does {node} come from?");
        let Some(same) = last.files.get(node) else { continue };
        let was_same =
            history.states.iter().rev().take_while(|state| state.files.get(node) == Some(same));
        let is_old = was_same.count() > 100;
        if let (Content::Data(data), Content::Data(expected), true) =
            (&file.content, &same.content, is_old)
        {
            let fits = |(byte, expected): (&u8, &u8)| byte == expected || *byte == 0;
            assert!(data.iter().zip(expected).all(fits), "{when}: {node} has other data");
        }
    }
}

/// The two rows of an index, by their headers, the newest one first: where the snapshot begins, and its
/// size.
fn rows(index: &[u8]) -> Vec<(usize, usize)> {
    let number = |at: usize| u64::from_le_bytes(index[at..][..8].try_into().unwrap());
    let mut rows: Vec<_> = [0, 4096]
        .map(|at| (number(at + 8), number(at + 16) as usize, number(at + 24) as usize))
        .into();
    rows.sort_by_key(|(generation, ..)| std::cmp::Reverse(*generation));
    rows.into_iter().filter(|row| row.0 > 0).map(|(_, start, size)| (start, size)).collect()
}

/// The row before a snapshot leads to the same files. So nothing is lost, also not what came later.
#[test]
fn a_damaged_snapshot_costs_nothing() {
    let mut random = Random::new(5);
    let mut tried = 0;
    while tried < 100 {
        let history = record(&mut random, 300);
        let mut contents = history.contents.clone();
        let index = contents.get_mut("index").unwrap();
        let rows = rows(index);
        let [(newest, size), (older, _)] = rows[..] else { continue };
        if older < newest {
            tried += 1;
        } else {
            continue; // It can have been overwritten in part.
        }
        index[newest + size / 2] ^= 1;
        let (found, rescued) = rescue(&history, contents).unwrap();
        assert!(rescued.is_complete);
        explain(&found, &[history.states.last().unwrap()], &|_, _| false).unwrap();
    }
}

const SECOND: i64 = 1_000_000_000;
const ONE_ROW: Limits =
    Limits { journal: u64::MAX, held: usize::MAX / 4, freed: u64::MAX, unused: 8 * 1024 };

fn open(disk: &Disk, image: &Option<Digest>) -> Result<Files, OpenError> {
    Files::open(stores(disk), options(disk, image))
}

/// Where the records of the only row are.
fn records(index: &[u8]) -> Vec<Range<usize>> {
    let (start, size) = rows(index)[0];
    let mut at = start + size;
    let mut records = Vec::new();
    loop {
        let len = u32::from_le_bytes(index[at..][..4].try_into().unwrap()) as usize;
        if len == 0 {
            return records;
        }
        records.push(at..at + 8 + len);
        at += 8 + len;
    }
}

/// The checksum of a change is wrong, and hours of work come after it. Nobody must lose that without a
/// word, as if somebody had pulled the plug.
#[test]
fn damage_does_not_end_the_row() {
    let mut random = Random::new(11);
    let (mut same, mut all, mut with_image) = (0, 0, 0);
    let (mut named_files, mut timed_files) = (0, 0);
    for _ in 0..seeds().end {
        let history = record_slowly(&mut random, 300, 20 * SECOND, Some(ONE_ROW));
        let last = history.states.last().unwrap();
        let mut contents = history.contents.clone();
        let index = contents.get_mut("index").unwrap();
        let records = records(index);
        let hits = 1 + random.below(3) as usize;
        for _ in 0..hits {
            let hit = &records[random.below(records.len() as u64 - 30) as usize];
            index[hit.start + random.below(hit.len() as u64) as usize] ^= 1 << random.below(8);
        }
        let disk = Disk::new(contents.clone());
        assert!(matches!(open(&disk, &history.image), Err(OpenError::Damaged(_))));
        let (found, rescued) = rescue(&history, contents).unwrap();
        assert!(!rescued.is_complete, "{rescued:?}");
        assert!((1..=hits).contains(&rescued.gaps.len()), "{hits} hits, and {rescued:?}");
        check_pieces(&history, &found, "after damage");
        let (by_name, by_time) = check_report(&history, &found, &rescued);
        (named_files, timed_files) = (named_files + by_name, timed_files + by_time);
        let named = last.files.iter().filter(|(_, file)| file.attributes.links > 0);
        for (node, file) in named {
            let is_same = |other: &ModelFile| {
                let (Attributes { size, modified, .. }, other_attributes) =
                    (file.attributes, other.attributes);
                (size, modified) == (other_attributes.size, other_attributes.modified)
                    && file.content == other.content
            };
            same += u32::from(found.files.get(node).is_some_and(is_same));
            all += 1;
        }
        with_image += u32::from(history.image.is_some());
    }
    println!("{same} of {all} files are as they were at the end, {with_image} times with an image");
    println!(
        "Of the others, {named_files} have a name in the report, and {timed_files} only a time"
    );
    assert!(same * 100 > all * 85 && with_image > 10);
}

/// A large file is written in many pieces, and one of them is gone. The others come after it in no time,
/// but the report still has its name. Pieces that are smaller than a block do not leave a hole.
#[test]
fn a_large_file_that_has_lost_a_piece_has_a_name() {
    lose_a_piece(20_000);
    lose_a_piece(1000);
}

fn lose_a_piece(piece_size: usize) {
    let disk = Disk::default();
    let mut options = options(&disk, &None);
    options.limits = ONE_ROW;
    let files: Files = Files::open(stores(&disk), options).unwrap();
    let mut time = START + SECOND;
    let mut perform = |operation: &Operation, step: i64| {
        time += step;
        let result = perform(&files, operation, time);
        assert!(!result.contains("Err"), "{result}");
    };
    let create = |name: &[u8]| Operation::Create {
        directory: files_root(&State::copy(&files)),
        name: name.to_vec(),
        what: 15,
        owner: Owner { permissions: 0o644, owner: 0, group: 0 },
    };
    let node = |name: &[u8]| {
        let state = State::copy(&files);
        let Content::Entries { entries, .. } = &state.files[&files_root(&state)].content else {
            panic!("the top is no directory");
        };
        *entries.iter().find(|(other, _)| other[..] == *name).unwrap().1
    };
    perform(&create(b"large"), SECOND);
    let large = node(b"large");
    let mut random = Random::new(23);
    for piece in 0..60 {
        let data: Vec<u8> = (0..piece_size).map(|_| random.next() as u8 | 1).collect();
        let position = Position::At((piece * piece_size) as u64);
        perform(&Operation::Write { node: large, position, data }, 1000);
    }
    for name in 0..10 {
        perform(&create(format!("later-{name}").as_bytes()), 20 * SECOND);
    }
    files.sync_all().unwrap();
    let state = State::copy(&files);
    let history = History {
        image: None,
        states: vec![state],
        contents: disk.contents(),
        start: START,
        step: 1,
    };
    let whole = &history.states[0].files[&large].content;
    let (mut wrong, mut gone) = (0, 0);
    for hit in records(&history.contents["index"]) {
        let mut contents = history.contents.clone();
        // Nothing of it can be read, not even which file it was about.
        contents.get_mut("index").unwrap()[hit.clone()].fill(0xff);
        // What is damaged at the end looks like a power cut.
        if open(&Disk::new(contents.clone()), &None).is_ok() {
            continue;
        }
        let (found, rescued) = rescue(&history, contents).unwrap();
        let is_named = rescued.names.iter().any(|(_, name)| name == b"large");
        match found.files.get(&large) {
            Some(file) if file.content == *whole => {}
            Some(_) => {
                assert!(is_named, "{hit:?}: {rescued:?}");
                wrong += 1;
            }
            None => gone += 1,
        }
    }
    println!("{wrong} times it was not right, {gone} times gone");
    assert!(wrong > 20 && gone <= 1);
}

/// Whoever gets files back has to know which ones are not right. So for each one that differs from how it
/// was, the report has its name, or at least the time of a change that is missing. Returns how many
/// there are of both.
fn check_report(history: &History, found: &State, rescued: &Rescued) -> (u32, u32) {
    let last = history.states.last().unwrap();
    let (mut by_name, mut by_time) = (0, 0);
    let names: Vec<&[u8]> = rescued
        .names
        .iter()
        .map(|(_, path)| path.rsplit(|byte| *byte == b'/').next().unwrap())
        .collect();
    for (node, file) in last.files.iter().filter(|(_, file)| file.attributes.links > 0) {
        let Content::Data(data) = &file.content else { continue };
        if found
            .files
            .get(node)
            .is_some_and(|it| matches!(&it.content, Content::Data(it) if it == data))
        {
            continue;
        }
        let is_named = last.files.values().any(|directory| match &directory.content {
            Content::Entries { entries, .. } => {
                entries.iter().any(|(name, other)| other == node && names.contains(&&name[..]))
            }
            _ => false,
        });
        if is_named {
            by_name += 1;
            continue;
        }
        let changes = history
            .states
            .windows(2)
            .enumerate()
            .filter(|(_, states)| states[0].files.get(node) != states[1].files.get(node));
        let mut times = changes.map(|(at, _)| history.start + (at as i64 + 1) * history.step);
        let is_in_gap =
            times.any(|time| rescued.gaps.iter().any(|gap| (gap.from..=gap.to).contains(&time)));
        assert!(is_in_gap, "nobody says that {node} is not right: {rescued:?}");
        by_time += 1;
    }
    (by_name, by_time)
}

/// The PC loses its power while something is written, and the disk has stored the end of that first.
#[test]
fn a_power_failure_is_no_damage() {
    let mut random = Random::new(13);
    for _ in 0..50 {
        let history = record_slowly(&mut random, 100, SECOND / 10, Some(ONE_ROW));
        let mut contents = history.contents.clone();
        let index = contents.get_mut("index").unwrap();
        let records = records(index);
        let hit = &records[records.len() - 2 - random.below(20) as usize];
        index[hit.clone()].fill(0);
        open(&Disk::new(contents), &history.image).unwrap().check().unwrap();
    }
}

/// Whatever people do, and whenever the browser is killed or the PC loses its power: nobody may read that
/// something is damaged. Everything is made safe every 5 seconds, as the kernel does it.
#[test]
fn what_is_fine_is_never_called_damaged() {
    let mut opened = 0;
    for seed in seeds() {
        let mut random = Random::new(seed);
        let disk = Disk::default();
        let limits = (random.below(3) == 0).then_some(ONE_ROW);
        let with_limits = || {
            let usual = options(&disk, &None);
            Options { limits: limits.unwrap_or(usual.limits), write_later: true, ..usual }
        };
        let files: Files = Files::open(stores(&disk), with_limits()).unwrap();
        let (model, mut time) = kill::start(&files);
        files.sync_all().unwrap();
        let (mut safe, mut safe_at) = (disk.contents(), time);
        disk.take_log();
        let mut events = Vec::new();
        for _ in 0..300 {
            time += match random.below(10) {
                0 => 300 * SECOND,
                1 | 2 => 20 * SECOND,
                _ => 1 + random.below(SECOND as u64) as i64,
            };
            if time - safe_at > 5 * SECOND {
                files.sync_all().unwrap();
                (safe, safe_at) = (disk.contents(), time);
                (_, events) = (disk.take_log(), Vec::new());
            }
            let operation = operation(&model.0.lock().unwrap(), &mut random, time);
            assert_eq!(perform(&files, &operation, time), perform(&model, &operation, time));
            if random.below(4) == 0 {
                let _ = files.try_write_out();
            }
            events.extend(disk.take_log());
            for contents in [disk.contents(), after_power_failure(&safe, &events, &mut random)] {
                let files = Files::open(stores(&Disk::new(contents)), with_limits());
                let files: Files = files.unwrap_or_else(|why| panic!("seed {seed}: {why:?}"));
                files.check().unwrap();
                opened += 1;
            }
        }
    }
    println!("{opened} times, nothing was called damaged");
}

/// The store with the contents of files ends too early. What was in it does not become zeros without a
/// word, except for what somebody was just writing.
#[test]
fn data_can_be_cut_off() {
    let mut random = Random::new(17);
    let (mut noticed, mut unnoticed) = (0, 0);
    for round in 0..100 {
        let limits = (round % 2 == 0).then_some(ONE_ROW);
        let history = record_slowly(&mut random, 300, 20 * SECOND, limits);
        let last = history.states.last().unwrap();
        let end = last.files.values().map(|file| file.attributes.changed).max().unwrap();
        let mut contents = history.contents.clone();
        let data = contents.get_mut("data").unwrap();
        if data.is_empty() {
            continue;
        }
        data.truncate(random.below(data.len() as u64) as usize);
        let disk = Disk::new(contents.clone());
        let damaged = |state: &State| {
            let is_other = |(node, file): (&Node, &ModelFile)| {
                // Whoever used a file without a name is gone.
                let other = &state.files.get(node)?.content;
                let (Content::Data(new), Content::Data(old)) = (other, &file.content) else {
                    return None;
                };
                (new != old).then_some(*node)
            };
            last.files.iter().filter_map(is_other).collect::<Vec<_>>()
        };
        match open(&disk, &history.image) {
            // Then only the newest files have lost something, if at all.
            Ok(files) => {
                unnoticed += 1;
                for node in damaged(&State::copy(&files)) {
                    let time = last.files[&node].attributes.changed;
                    assert!(time > end - 100 * SECOND, "{node} is older");
                }
            }
            Err(OpenError::Damaged(_)) => {
                noticed += 1;
                let (found, rescued) = rescue(&history, contents).unwrap();
                let damaged = damaged(&found);
                assert!(damaged.len() as u64 <= rescued.incomplete, "{damaged:?} {rescued:?}");
                let named = rescued.names.iter().filter(|(loss, _)| *loss == Loss::Incomplete);
                assert_eq!(named.count() as u64, rescued.incomplete);
                // If only deleted files had something there, everything is still right.
                assert_eq!(
                    rescued.is_complete,
                    rescued.incomplete == 0,
                    "{rescued:?} {:?} {:?}",
                    disk.contents()["data"].len(),
                    rows(&history.contents["index"])
                );
            }
            Err(error) => panic!("{error:?}"),
        }
    }
    println!("{noticed} noticed, {unnoticed} not");
    assert!(noticed > 50);
}

/// Most volumes with the code of a project never have a second snapshot.
#[test]
fn the_first_row_can_lose_its_beginning() {
    let mut random = Random::new(3);
    let mut tried = 0;
    while tried < 50 {
        let history = record(&mut random, 40);
        let mut contents = history.contents.clone();
        let index = contents.get_mut("index").unwrap();
        let rows = rows(index);
        let mut last = history.states.last().unwrap().clone();
        last.forget_uses();
        if rows.len() > 1 || history.image.is_some() || last.files.len() < 5 {
            continue;
        }
        tried += 1;
        // Also the first change, and the one at which this ends.
        let (start, size) = rows[0];
        index[start..start + size + 40].fill(0);
        let (found, rescued) = rescue(&history, contents).unwrap();
        check_pieces(&history, &found, "without a beginning");
        let is_there = |node: &&Node| found.files.contains_key(node);
        let count = last.files.keys().filter(is_there).count();
        assert!(count + 2 >= last.files.len(), "{count} of {}: {rescued:?}", last.files.len());
    }
}

#[test]
fn files_without_headers_are_still_there() {
    let mut random = Random::new(7);
    for _ in 0..10 {
        let history = record(&mut random, 100);
        if history.image.is_some() {
            continue;
        }
        let mut contents = history.contents.clone();
        contents.get_mut("index").unwrap()[..8192].fill(0);
        let (found, rescued) = rescue(&history, contents).unwrap();
        let mut last = history.states.last().unwrap().clone();
        last.forget_uses();
        assert!(!rescued.is_complete);
        let missing: Vec<_> =
            last.files.keys().filter(|node| !found.files.contains_key(node)).collect();
        assert!(
            missing.is_empty(),
            "{missing:?} {rescued:?} {:?}",
            rows(&history.contents["index"])
        );
        check_pieces(&history, &found, "without headers");
    }
}
