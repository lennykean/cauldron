//! The downloads of images that go on, for everybody who looks at what happens here. Without this, only
//! the terminal knows that `docker run` is still downloading something.

use crate::host::{PullProgress, PullStep};
use crate::{Engine, Host};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use wci_api::image_name::ImageName;
use wci_api::machine::MachinePull;

pub(crate) struct Pull {
    image: String,
    /// The ID of the container with the program that wants it. None for people, and for the page.
    by: Option<String>,
    /// How much of each layer is here, and how large it is, by its digest.
    layers: RefCell<BTreeMap<String, (u64, u64)>>,
}

impl Pull {
    pub(crate) fn image(&self) -> &str {
        &self.image
    }

    pub fn note(&self, PullProgress { layer, step }: &PullProgress) {
        let mut layers = self.layers.borrow_mut();
        let (done, total) = layers.entry(layer.clone()).or_default();
        match *step {
            PullStep::Found { size } => *total = size,
            // There is nothing to download.
            PullStep::Exists => (*done, *total) = (0, 0),
            PullStep::Downloading { done: now, total: all } => (*done, *total) = (now, all),
            PullStep::Downloaded | PullStep::Unpacking { .. } | PullStep::Finished => {
                *done = *total
            }
        }
    }

    fn describe(&self) -> MachinePull {
        let layers = self.layers.borrow();
        let (done, total) = layers.values().fold((0, 0), |sum, it| (sum.0 + it.0, sum.1 + it.1));
        MachinePull { image: self.image.clone(), by: self.by.clone(), done, total }
    }
}

/// The download goes on until this is dropped, also if it fails or its client leaves.
pub(crate) struct Going<H: Host>(Engine<H>, Rc<Pull>);

impl<H: Host> std::ops::Deref for Going<H> {
    type Target = Pull;

    fn deref(&self) -> &Pull {
        &self.1
    }
}

impl<H: Host> Drop for Going<H> {
    fn drop(&mut self) {
        self.0.pulls.borrow_mut().retain(|other| !Rc::ptr_eq(other, &self.1));
    }
}

impl<H: Host> Engine<H> {
    pub(crate) fn begin_pull(&self, name: &ImageName) -> Going<H> {
        let by = self.asker().container.clone();
        let pull = Rc::new(Pull { image: name.short(), by, layers: RefCell::default() });
        self.pulls.borrow_mut().push(pull.clone());
        Going(self.clone(), pull)
    }

    /// The oldest one comes first.
    pub(crate) fn pulls(&self) -> Vec<MachinePull> {
        self.pulls.borrow().iter().map(|pull| pull.describe()).collect()
    }
}
