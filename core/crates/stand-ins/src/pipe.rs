//! A pipe between two programs, or between a program and the engine.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::rc::Rc;
use wci_core::Watch;

/// How much fits before the writer has to wait, as in Linux.
const CAPACITY: usize = 64 << 10;

pub(crate) struct Pipe<T> {
    items: RefCell<VecDeque<(T, usize)>>,
    bytes: Cell<usize>,
    is_ended: Cell<bool>,
    is_abandoned: Cell<bool>,
    changed: Watch,
}

impl<T> Pipe<T> {
    pub fn new() -> Rc<Self> {
        Rc::new(Pipe {
            items: RefCell::default(),
            bytes: Cell::default(),
            is_ended: Cell::default(),
            is_abandoned: Cell::default(),
            changed: Watch::default(),
        })
    }

    /// Waits until there is room. Returns false if nobody reads any more.
    pub async fn write(&self, item: T, bytes: usize) -> bool {
        let is_abandoned = || self.is_abandoned.get() || self.is_ended.get();
        let has_room = || (is_abandoned() || self.bytes.get() < CAPACITY).then_some(());
        self.changed.until(has_room).await;
        if is_abandoned() {
            return false;
        }
        self.push(item, bytes);
        true
    }

    /// Writes even if there is no room.
    pub fn push(&self, item: T, bytes: usize) {
        if !self.is_ended.get() {
            self.items.borrow_mut().push_back((item, bytes));
            self.bytes.set(self.bytes.get() + bytes);
            self.changed.notify();
        }
    }

    /// Waits for the next piece. Returns `None` at the end.
    pub async fn read(&self) -> Option<T> {
        let (item, bytes) = self
            .changed
            .until(|| match self.items.borrow_mut().pop_front() {
                Some(item) => Some(Some(item)),
                None => self.is_ended.get().then_some(None),
            })
            .await?;
        self.bytes.set(self.bytes.get() - bytes);
        self.changed.notify();
        Some(item)
    }

    /// Puts something back that the reader did not need.
    pub fn unread(&self, item: T, bytes: usize) {
        self.items.borrow_mut().push_front((item, bytes));
        self.bytes.set(self.bytes.get() + bytes);
        self.changed.notify();
    }

    /// Nobody writes any more. What is already there can still be read.
    pub fn end(&self) {
        self.is_ended.set(true);
        self.changed.notify();
    }

    /// Nobody reads any more.
    pub fn abandon(&self) {
        self.is_abandoned.set(true);
        self.items.borrow_mut().clear();
        self.bytes.set(0);
        self.changed.notify();
    }
}
