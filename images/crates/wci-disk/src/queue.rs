//! What the disk's thread has to do.

use crate::frames::FrameRef;
use alloc::collections::VecDeque;
use alloc::vec::Vec;
use core::mem::take;
use wci_file_system::Error;

/// A request that nothing depends on, so it can overtake all others.
pub enum Urgent {
    /// Some pages in a row, which are all there as `Loading`.
    Load { store: u32, first: u32, count: u32 },
    /// Makes the file of a store larger, if possible to the better size. If nobody waits for that,
    /// `needed` is missing.
    Grow { store: u32, needed: Option<u64>, better: u64 },
}

impl Urgent {
    pub fn store(&self) -> u32 {
        match self {
            Urgent::Load { store, .. } | Urgent::Grow { store, .. } => *store,
        }
    }
}

/// A step that has to wait for all steps in front of it.
pub enum Step {
    /// Some pages in a row. They are `Queued` or `Replaced`.
    Pages {
        store: u32,
        first: u32,
        frames: Vec<FrameRef>,
    },
    /// For stores without pages in memory.
    Bytes {
        store: u32,
        position: u64,
        data: Vec<u8>,
    },
    Flush {
        store: u32,
    },
    /// Makes the file of a store as short as it can be then.
    Shrink {
        store: u32,
    },
}

impl Step {
    pub fn store(&self) -> u32 {
        match self {
            Step::Pages { store, .. } | Step::Bytes { store, .. } => *store,
            Step::Flush { store } | Step::Shrink { store } => *store,
        }
    }
}

/// The steps for a store, or for two stores that belong together.
#[derive(Default)]
pub struct Queue {
    /// With their numbers. Some can be missing in between, see `remove_steps`.
    steps: VecDeque<(u32, Step)>,
    /// The step that the disk's thread is busy with, which is then no longer in the list.
    busy: Option<u32>,
    /// Why the first step does not work. It stays where it is, because the ones behind it depend on
    /// it. See [`Cache::try_again`](crate::Cache::try_again).
    pub error: Option<Error>,
    /// The number of the last step that was added.
    last: u32,
    /// How many threads wait for a step.
    pub waiting: u32,
    /// How many stores use it.
    pub stores: u32,
}

impl Queue {
    pub fn add(&mut self, step: Step) {
        self.last = self.last.wrapping_add(1);
        self.steps.push_back((self.last, step));
    }

    /// The last step, if it has not begun yet.
    pub fn back_mut(&mut self) -> Option<&mut Step> {
        self.steps.back_mut().map(|(_, step)| step)
    }

    /// The number of the last step, for `has_done`.
    pub fn last(&self) -> u32 {
        self.last
    }

    /// Whether this step and all in front of it are done.
    pub fn has_done(&self, step: u32) -> bool {
        let first = self.busy.or_else(|| self.steps.front().map(|(number, _)| *number));
        first.is_none_or(|first| first.wrapping_sub(step) as i32 > 0)
    }

    /// Whether the disk's thread can go on here.
    pub fn is_ready(&self) -> bool {
        !self.steps.is_empty() && self.busy.is_none() && self.error.is_none()
    }

    pub fn is_empty(&self) -> bool {
        self.steps.is_empty() && self.busy.is_none()
    }

    /// Takes out all steps for a store that is no longer in use.
    pub fn remove_steps(&mut self, store: u32) -> Vec<Step> {
        let mut gone = Vec::new();
        for (number, step) in take(&mut self.steps) {
            match step.store() == store {
                true => gone.push(step),
                false => self.steps.push_back((number, step)),
            }
        }
        self.error = None;
        gone
    }

    pub fn begin(&mut self) -> Option<Step> {
        let (number, step) = self.steps.pop_front()?;
        self.busy = Some(number);
        Some(step)
    }

    pub fn finish(&mut self) {
        self.busy = None;
    }

    pub fn fail(&mut self, step: Step, error: Error) {
        let number = self.busy.take().unwrap_or(self.last);
        self.steps.push_front((number, step));
        self.error = Some(error);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_keep_their_numbers_when_others_go() {
        let mut queue = Queue::default();
        let mut add = |store| {
            queue.add(Step::Flush { store });
            queue.last()
        };
        let [_, step, _, _] = [0, 1, 0, 0].map(&mut add);
        assert_eq!(queue.remove_steps(0).len(), 3);
        assert!(!queue.has_done(step));
        assert!(queue.begin().is_some() && !queue.has_done(step));
        queue.finish();
        assert!(queue.has_done(step) && queue.is_empty());
    }
}
