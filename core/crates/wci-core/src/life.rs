//! Background tasks and mutating entry points of the engine that can be held still together for a
//! checkpoint boundary.
//!
//! When [`Life::hold`] begins, it immediately closes the gate to new [`Life::enter_change`]
//! mutations, drains every in-flight [`Change`], and then freezes all background [`Holdable`] tasks.
//! Each task still runs directly on the host executor so FIFO scheduling order stays identical
//! whenever tasks are not held.

use crate::watch::Watch;
use futures::future::LocalBoxFuture;
use std::cell::{Cell, RefCell};
use std::pin::Pin;
use std::rc::Rc;
use std::task::{Context, Poll, Waker};

pub(crate) struct Life {
    /// False while holding or held: blocks new [`Life::enter_change`] callers from starting.
    accepting: Cell<bool>,
    /// Notified when `accepting` becomes true again.
    opened: Watch,
    is_held: Cell<bool>,
    /// Wakers of background tasks that tried to poll while held.
    waiters: RefCell<Vec<Waker>>,
    /// Multi-step changes currently in progress.
    changes: Cell<usize>,
    /// Notified when `changes` reaches zero or the drain is cancelled.
    changed: Watch,
}

impl Default for Life {
    fn default() -> Self {
        Life {
            accepting: Cell::new(true),
            opened: Watch::default(),
            is_held: Cell::default(),
            waiters: RefCell::default(),
            changes: Cell::default(),
            changed: Watch::default(),
        }
    }
}

/// A multi-step engine mutation that no checkpoint boundary may divide.
pub(crate) struct Change(Rc<Life>);

impl Drop for Change {
    fn drop(&mut self) {
        self.0.changes.set(self.0.changes.get().saturating_sub(1));
        if self.0.changes.get() == 0 {
            self.0.changed.notify();
        }
    }
}

/// While held, no new engine mutations start and no background task polls. Dropping this guard
/// releases both unless [`keep_held`](Stillness::keep_held) was called (used after a committed
/// manual Suspend so no further guest or engine progress occurs).
pub(crate) struct Stillness {
    life: Rc<Life>,
    release_on_drop: bool,
}

impl Stillness {
    /// Keeps engine tasks and mutation entry points frozen even after this guard is dropped.
    pub fn keep_held(mut self) {
        self.release_on_drop = false;
    }
}

impl Drop for Stillness {
    fn drop(&mut self) {
        if self.release_on_drop {
            self.life.release();
        }
    }
}

struct Holdable {
    life: Rc<Life>,
    inner: LocalBoxFuture<'static, ()>,
}

impl Future for Holdable {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<()> {
        if self.life.is_held.get() {
            self.life.waiters.borrow_mut().push(context.waker().clone());
            return Poll::Pending;
        }
        self.inner.as_mut().poll(context)
    }
}

impl Life {
    /// Wraps a background engine task so it pauses whenever [`Life::hold`] is active without
    /// changing normal host executor scheduling order.
    pub fn wrap(self: &Rc<Self>, task: LocalBoxFuture<'static, ()>) -> LocalBoxFuture<'static, ()> {
        Box::pin(Holdable { life: self.clone(), inner: task })
    }

    /// Waits until no checkpoint is holding the engine, then registers an in-flight mutation.
    /// Never admits a new change while [`Life::hold`] is active or waiting to drain.
    pub async fn enter_change(self: &Rc<Self>) -> Change {
        self.opened
            .until(|| {
                self.accepting.get().then(|| {
                    self.changes.set(self.changes.get() + 1);
                    Change(self.clone())
                })
            })
            .await
    }

    /// Closes the gate to new mutations, waits until all in-flight [`Change`]s finish, and then
    /// holds all background engine tasks until the returned [`Stillness`] guard is dropped.
    pub async fn hold(self: &Rc<Self>) -> Stillness {
        // A caller can cancel while we wait for an in-flight request to finish.
        let still = Stillness { life: self.clone(), release_on_drop: true };
        self.accepting.set(false);
        self.changed.until(|| (self.changes.get() == 0).then(|| self.is_held.set(true))).await;
        still
    }

    pub fn release(&self) {
        self.is_held.set(false);
        self.accepting.set(true);
        // A stalled change could otherwise retain every timed-out checkpoint's waker.
        self.changed.notify();
        for waker in self.waiters.take() {
            waker.wake();
        }
        self.opened.notify();
    }

    #[cfg(test)]
    pub fn is_held(&self) -> bool {
        self.is_held.get()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::LocalPool;
    use futures::task::LocalSpawnExt;

    struct Test {
        pool: LocalPool,
        life: Rc<Life>,
        steps: Rc<RefCell<String>>,
        next: Rc<Watch>,
        turn: Rc<Cell<u32>>,
    }

    impl Test {
        fn new() -> Self {
            Test {
                pool: LocalPool::new(),
                life: Rc::new(Life::default()),
                steps: Rc::default(),
                next: Rc::default(),
                turn: Rc::default(),
            }
        }

        fn add(&self, name: char) {
            let (steps, next, turn) = (self.steps.clone(), self.next.clone(), self.turn.clone());
            let task = self.life.wrap(Box::pin(async move {
                loop {
                    steps.borrow_mut().push(name);
                    let now = turn.get();
                    next.until(|| (turn.get() > now).then_some(())).await;
                }
            }));
            self.pool.spawner().spawn_local(task).unwrap();
        }

        fn turn(&mut self) -> String {
            self.turn.set(self.turn.get() + 1);
            self.next.notify();
            self.look()
        }

        fn look(&mut self) -> String {
            self.pool.run_until_stalled();
            let mut steps: Vec<char> = self.steps.take().chars().collect();
            steps.sort();
            steps.into_iter().collect()
        }
    }

    #[test]
    fn tasks_wait_while_held_and_resume_on_drop() {
        let mut test = Test::new();
        test.add('a');
        test.add('b');
        assert_eq!((test.look(), test.turn()), ("ab".into(), "ab".into()));
        let still = test.pool.run_until(test.life.hold());
        test.add('c');
        assert_eq!((test.turn(), test.turn()), (String::new(), String::new()));
        drop(still);
        assert_eq!((test.look(), test.turn()), ("abc".into(), "abc".into()));
    }

    #[test]
    fn keep_held_freezes_tasks_after_drop() {
        let mut test = Test::new();
        test.add('a');
        assert_eq!(test.look(), "a");
        let still = test.pool.run_until(test.life.hold());
        still.keep_held();
        assert_eq!((test.turn(), test.turn()), (String::new(), String::new()));
        assert!(test.life.is_held());
    }

    #[test]
    fn cancelled_drain_wakes_and_releases_the_checkpoint_task() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::task::Wake;

        struct Task {
            wakes: AtomicUsize,
        }
        impl Wake for Task {
            fn wake(self: Arc<Self>) {
                self.wakes.fetch_add(1, Ordering::Relaxed);
            }
        }

        let mut test = Test::new();
        let _stalled = test.pool.run_until(test.life.enter_change());
        let task = Arc::new(Task { wakes: AtomicUsize::new(0) });
        {
            let waker = Waker::from(task.clone());
            let mut hold = std::pin::pin!(test.life.hold());
            assert!(hold.as_mut().poll(&mut Context::from_waker(&waker)).is_pending());
            assert_eq!(task.wakes.load(Ordering::Relaxed), 0);
        }
        assert_eq!(task.wakes.load(Ordering::Relaxed), 1);
        assert_eq!(Arc::strong_count(&task), 1);
    }

    #[test]
    fn hold_drains_in_flight_and_blocks_new_changes_until_release() {
        let mut test = Test::new();
        let in_flight = test.pool.run_until(test.life.enter_change());
        let life = test.life.clone();
        let held = Rc::new(Cell::new(false));
        let held_flag = held.clone();
        let still_slot: Rc<RefCell<Option<Stillness>>> = Rc::default();
        let slot_copy = still_slot.clone();
        test.pool
            .spawner()
            .spawn_local(async move {
                let still = life.hold().await;
                held_flag.set(true);
                *slot_copy.borrow_mut() = Some(still);
            })
            .unwrap();
        // Start polling hold(): accepting is now false, but changes == 1 so not held yet.
        test.pool.run_until_stalled();
        assert!(!held.get());

        // A new mutation arriving while hold() is waiting MUST wait too.
        let entered = Rc::new(Cell::new(false));
        let entered_flag = entered.clone();
        let life2 = test.life.clone();
        test.pool
            .spawner()
            .spawn_local(async move {
                let _c = life2.enter_change().await;
                entered_flag.set(true);
            })
            .unwrap();
        test.pool.run_until_stalled();
        assert!(!entered.get(), "new change must not enter while hold() is draining");

        // Drop in_flight: hold() completes, new change STILL blocked while held!
        drop(in_flight);
        test.pool.run_until_stalled();
        assert!(held.get());
        assert!(!entered.get(), "new change must not enter while held");

        // Release Stillness: blocked change now proceeds.
        still_slot.borrow_mut().take();
        test.pool.run_until_stalled();
        assert!(entered.get());
    }
}
