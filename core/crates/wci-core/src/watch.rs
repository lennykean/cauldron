use std::cell::RefCell;
use std::future::poll_fn;
use std::task::{Poll, Waker};

/// Lets tasks wait until something has changed.
///
/// Whoever changes the thing calls [`notify`](Watch::notify), and every waiting task looks again.
/// There is only one thread, so nothing can change between looking and going to sleep.
#[derive(Default)]
pub struct Watch {
    waiting: RefCell<Vec<Waker>>,
}

impl Watch {
    pub fn notify(&self) {
        for waker in self.waiting.take() {
            waker.wake();
        }
    }

    /// Waits until `check` returns something.
    pub async fn until<T>(&self, mut check: impl FnMut() -> Option<T>) -> T {
        poll_fn(|context| {
            if let Some(value) = check() {
                return Poll::Ready(value);
            }
            let mut waiting = self.waiting.borrow_mut();
            if !waiting.iter().any(|waker| waker.will_wake(context.waker())) {
                waiting.push(context.waker().clone());
            }
            Poll::Pending
        })
        .await
    }
}
