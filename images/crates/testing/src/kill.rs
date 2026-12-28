//! Finds out whether files are intact after the program that wrote them was killed.
//!
//! The writer does random operations that only depend on a number. After it was killed, the checker
//! does the same operations again on a model, and looks for the one after which the model has exactly
//! the files that were found.

use crate::model::{Content, Model, ModelFile, START, State};
use crate::random::{Random, operation, perform};
use wci_files::file_system::{Attributes, Node, Time};
use wci_files::{Limits, Lock, Options, State as Inner, Store, StoredFiles};

/// So small that a snapshot is written every few dozen operations. That is the most delicate moment.
pub const LIMITS: Limits = Limits { journal: 40_000, held: 30, freed: 40, unused: 8 * 1024 };

pub fn options<S>(write_later: bool) -> Options<S> {
    Options { limits: LIMITS, write_later, now: START, ..Options::default() }
}

/// The state from which a writer or a checker starts. Both have to see the same one.
pub fn start<S, L>(files: &StoredFiles<S, L>) -> (Model, Time)
where
    S: Store + Send + Sync,
    L: Lock<Inner<S>> + Sync,
{
    let mut state = State::copy(files);
    let latest = state.files.values().map(|file| file.attributes.changed).max().unwrap_or(0);
    // A deleted file can have had the highest number, which is not used again.
    state.next = files.next_node();
    state.has_nameless = files.image().is_none();
    (Model(state.into()), latest)
}

/// Does random operations until `is_enough` says so, or until somebody kills this program. After
/// each operation, `done` gets their number.
pub fn write<S, L>(
    files: &StoredFiles<S, L>,
    seed: u64,
    done: &mut dyn FnMut(u64),
    is_enough: &mut dyn FnMut() -> bool,
) -> Result<(), String>
where
    S: Store + Send + Sync,
    L: Lock<Inner<S>> + Sync,
{
    let (model, latest) = start(files);
    let mut random = Random::new(seed);
    for number in 1.. {
        if is_enough() {
            break;
        }
        let time = latest + number as Time;
        let state = model.0.lock().unwrap().clone();
        let operation = operation(&state, &mut random, time);
        let (actual, expected) =
            (perform(files, &operation, time), perform(&model, &operation, time));
        if actual != expected {
            return Err(format!("operation {number}, {operation:?}: {actual}, not {expected}"));
        }
        done(number);
    }
    Ok(())
}

/// Checks the files that a killed writer left behind. `before` is a copy from before it started, and
/// `done` is a number of operations that it had finished for sure. Returns how many it had really
/// finished.
///
/// The writer must not have used `write_later`. Then only the operation that was going on when it was
/// killed can be missing or incomplete.
pub fn check<S, L>(
    before: &StoredFiles<S, L>,
    found: &StoredFiles<S, L>,
    seed: u64,
    done: u64,
) -> Result<u64, String>
where
    S: Store + Send + Sync,
    L: Lock<Inner<S>> + Sync,
{
    /// The harness may not know how far the writer really got.
    const FURTHER: u64 = 200_000;
    found.check().map_err(|why| format!("{why:?}"))?;
    let files = State::copy(found);
    let (model, latest) = start(before);
    let mut random = Random::new(seed);
    let mut why = String::new();
    let mut last = model.0.lock().unwrap().clone();
    for number in 0..=done + FURTHER {
        let time = latest + number as Time + 1;
        let operation = operation(&last, &mut random, time);
        perform(&model, &operation, time);
        let next = model.0.lock().unwrap().clone();
        if number >= done {
            match explain(&files, &[&last, &next], &|_, _| false) {
                Ok(()) => return Ok(number),
                Err(problem) if number <= done + 1 => why += &format!("{number}: {problem}\n"),
                Err(_) => {}
            }
        }
        last = next;
    }
    Err(format!("this is none of the states that the files were in after operation {done}:\n{why}"))
}

/// Whether the files are as in the first of these states. The later ones can have left traces in the
/// data, because existing blocks are overwritten in place. `is_open` says which bytes of a node can
/// have any other value as well.
pub fn explain(
    found: &State,
    states: &[&State],
    is_open: &dyn Fn(Node, usize) -> bool,
) -> Result<(), String> {
    let mut expected = states[0].clone();
    expected.forget_uses();
    if !found.files.keys().eq(expected.files.keys()) {
        return Err("other files".into());
    }
    for (node, expected) in &expected.files {
        let found = &found.files[node];
        let without_times = |file: &ModelFile| {
            let (read, modified, changed) = (0, 0, 0);
            Attributes { blocks: 0, read, modified, changed, ..file.attributes }
        };
        if without_times(found) != without_times(expected) {
            return Err(format!("other attributes of node {node}"));
        }
        if found.extended != expected.extended {
            let (found, expected) = (&found.extended, &expected.extended);
            return Err(format!("node {node} has {found:?} instead of {expected:?}"));
        }
        // Times of writes to existing blocks can be missing, but they never come from the future.
        if found.attributes.modified > expected.attributes.modified {
            return Err(format!("node {node} is from the future"));
        }
        match (&found.content, &expected.content) {
            (Content::Data(data), Content::Data(wanted)) if data != wanted => {
                for (at, byte) in data.iter().enumerate() {
                    let is_known = values(states, *node, at).any(|value| value == *byte);
                    if !is_known && !is_open(*node, at) {
                        return Err(format!("byte {at} of node {node} is {byte}"));
                    }
                }
            }
            (found, expected) if found == expected => {}
            _ => return Err(format!("other content of node {node}")),
        }
    }
    Ok(())
}

/// The values that a byte had in these states, until the file became shorter or was deleted.
pub fn values<'a>(states: &'a [&State], node: Node, at: usize) -> impl Iterator<Item = u8> + 'a {
    states.iter().map_while(move |state| match &state.files.get(&node)?.content {
        Content::Data(data) => data.get(at).copied(),
        _ => None,
    })
}
