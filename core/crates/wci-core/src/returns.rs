//! What ran when the engine ended runs again with the next one. If it was the reason for the end, that
//! would go on forever, and nobody could get past it. So after a few ends in a row that nobody wanted,
//! right after something had come back, everything stays off once.

use crate::host::Clock;
use crate::{Engine, Host};
use std::cell::{Cell, RefCell};
use std::rc::{Rc, Weak};
use std::time::Duration;
use wci_api::containers::EndedBy;

/// After this many ends.
const TRIES: u32 = 2;
/// Stored in place of the number once it is certain. The page can be loaded again before anything has
/// asked, for example after "Try Again", and that must not count as a new beginning.
const TOO_MANY: u32 = TRIES + 1;
/// If the engine lives longer than this after everything is back, its end has another reason.
const SHORT: Duration = Duration::from_secs(10);

/// Until then, everybody has stored that nothing comes back. If the engine ends earlier, the next one has
/// to hold it back again.
const FORGET: Duration = Duration::from_secs(2);

/// What people see at a container that stays off for this reason.
const REASON: &str = "stays off, because Cauldron broke twice right after starting it";

/// Keep it until everything is back.
#[derive(Clone)]
pub struct Trial(#[expect(dead_code)] Rc<()>);

/// How the previous engine ended.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Close {
    /// Ended without closing cleanly (crash, forced kill, or first boot).
    #[default]
    No,
    /// Closed cleanly while still opening. Only a restart count raised by one of these openings
    /// may be taken back; earlier crashes stay counted.
    Opening(Vec<String>),
    /// Finished opening and closed cleanly (or stopped cleanly).
    Ready,
}

#[derive(Default)]
pub(crate) struct State {
    /// How many times in a row the engine has ended during a trial.
    ends: Cell<u32>,
    /// Identifies this opening so a clean close before it finishes takes back only its own count.
    opening_id: Option<String>,
    trial: RefCell<Weak<()>>,
    has_given_up: Cell<bool>,
}

impl State {
    /// `ends` is what the last engine has stored. It counts its own end before it is there.
    pub fn new(
        ends: u32,
        last_opening: Option<(String, u32)>,
        close: Close,
        opening_id: Option<String>,
    ) -> Self {
        let ends = match close {
            Close::Ready => {
                if ends == TOO_MANY {
                    TOO_MANY
                } else {
                    0
                }
            }
            Close::Opening(aborted) => {
                let effective = match last_opening {
                    Some((id, before)) if aborted.iter().any(|one| one == &id) => before,
                    _ => ends,
                };
                if effective >= TRIES { TOO_MANY } else { effective }
            }
            Close::No => {
                if ends >= TRIES {
                    TOO_MANY
                } else {
                    ends
                }
            }
        };
        State { ends: Cell::new(ends), opening_id, ..State::default() }
    }
}

/// For the parts of wci that bring something back.
pub trait Returns {
    /// Call this before anything starts that ran before. If there is no trial, it has to stay off.
    fn begin(&self) -> Option<Trial>;
    /// Says at the container why it stays off.
    fn hold_back(&self, id: &str);
}

impl<H: Host> Returns for Engine<H> {
    fn begin(&self) -> Option<Trial> {
        let state = &self.returns;
        if state.has_given_up.get() {
            return None;
        }
        if let Some(trial) = state.trial.borrow().upgrade() {
            return Some(Trial(trial));
        }
        if state.ends.get() == TOO_MANY {
            state.has_given_up.set(true);
            let engine = self.clone();
            self.spawn(async move {
                engine.host.clock().sleep(FORGET).await;
                engine.note_ends(0);
            });
            return None;
        }
        let before = state.ends.get();
        if let Some(id) = &state.opening_id
            && let Err(error) = self.journal.put("opening/last", &(id.as_str(), before))
        {
            self.host.warn(&format!("The opening that raised the count: {error}"));
        }
        // This has to be stored before anything starts.
        self.note_ends(before + 1);
        let trial = Rc::new(());
        *state.trial.borrow_mut() = Rc::downgrade(&trial);
        let (engine, own) = (self.clone(), trial.clone());
        self.spawn(async move {
            loop {
                engine.host.clock().sleep(SHORT).await;
                if Rc::strong_count(&own) == 1 {
                    break;
                }
            }
            engine.note_ends(0);
        });
        Some(Trial(trial))
    }

    fn hold_back(&self, id: &str) {
        let Ok(container) = self.container(id) else { return };
        // Whatever has ended by itself has a reason of its own.
        if container.state.borrow().ended_by() == Some(EndedBy::Engine) {
            container.state.borrow_mut().error = REASON.into();
            self.save_state(&container);
        }
    }
}

impl<H: Host> Engine<H> {
    /// For the start of the engine.
    pub(crate) fn remember_ends(&self) {
        if self.returns.ends.get() == TOO_MANY {
            self.note_ends(TOO_MANY);
        }
    }

    fn note_ends(&self, ends: u32) {
        self.returns.ends.set(ends);
        if let Err(error) = self.journal.put("returns/ends", &ends) {
            self.host.warn(&format!("How often the engine has ended: {error}"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ready_close_resets_ends_except_too_many() {
        assert_eq!(State::new(0, None, Close::Ready, None).ends.get(), 0);
        assert_eq!(State::new(1, None, Close::Ready, None).ends.get(), 0);
        assert_eq!(State::new(2, None, Close::Ready, None).ends.get(), 0);
        assert_eq!(State::new(TOO_MANY, None, Close::Ready, None).ends.get(), TOO_MANY);
    }

    #[test]
    fn opening_close_takes_back_only_its_own_count() {
        // 0 -> 1 during opening, closed cleanly mid-open => back to 0.
        assert_eq!(
            State::new(1, Some(("open-1".into(), 0)), Close::Opening(vec!["open-1".into()]), None)
                .ends
                .get(),
            0
        );
        // 1 prior crash -> 2 during opening, closed cleanly mid-open => back to 1 (keeps the prior crash).
        assert_eq!(
            State::new(2, Some(("open-2".into(), 1)), Close::Opening(vec!["open-2".into()]), None)
                .ends
                .get(),
            1
        );
        // Chained mid-open close before next opening ran begin() => still takes back open-2's count.
        assert_eq!(
            State::new(
                2,
                Some(("open-2".into(), 1)),
                Close::Opening(vec!["open-2".into(), "open-3".into()]),
                None
            )
            .ends
            .get(),
            1
        );
    }

    #[test]
    fn opening_close_never_erases_earlier_crashes() {
        // After 2 crashes (windows.test.mjs "Try Again"), reloading mid-open before or after TOO_MANY keeps TOO_MANY.
        assert_eq!(
            State::new(2, None, Close::Opening(vec!["try-again".into()]), None).ends.get(),
            TOO_MANY
        );
        assert_eq!(
            State::new(
                2,
                Some(("earlier-run".into(), 0)),
                Close::Opening(vec!["try-again".into()]),
                None
            )
            .ends
            .get(),
            TOO_MANY
        );
        assert_eq!(
            State::new(
                TOO_MANY,
                Some(("try-again".into(), 2)),
                Close::Opening(vec!["try-again".into()]),
                None
            )
            .ends
            .get(),
            TOO_MANY
        );
        // 1 prior crash, closed mid-open before begin() ran => 1 stays 1.
        assert_eq!(
            State::new(
                1,
                Some(("earlier-run".into(), 0)),
                Close::Opening(vec!["open-2".into()]),
                None
            )
            .ends
            .get(),
            1
        );
    }

    #[test]
    fn crash_without_close_reaches_too_many() {
        assert_eq!(State::new(0, None, Close::No, None).ends.get(), 0);
        assert_eq!(State::new(1, None, Close::No, None).ends.get(), 1);
        assert_eq!(State::new(2, Some(("open-1".into(), 0)), Close::No, None).ends.get(), TOO_MANY);
    }
}
