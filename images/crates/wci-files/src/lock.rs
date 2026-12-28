/// Protects a value that several threads use. The kernel has its own kind of lock, and passes it in.
pub trait Lock<T> {
    fn new(value: T) -> Self;
    fn with<R>(&self, act: impl FnOnce(&mut T) -> R) -> R;
    /// Does nothing if another thread has the lock.
    fn try_with<R>(&self, act: impl FnOnce(&mut T) -> R) -> Option<R>;
}

#[cfg(feature = "std")]
impl<T> Lock<T> for std::sync::Mutex<T> {
    fn new(value: T) -> Self {
        std::sync::Mutex::new(value)
    }

    fn with<R>(&self, act: impl FnOnce(&mut T) -> R) -> R {
        act(&mut self.lock().unwrap_or_else(std::sync::PoisonError::into_inner))
    }

    fn try_with<R>(&self, act: impl FnOnce(&mut T) -> R) -> Option<R> {
        use std::sync::TryLockError::{Poisoned, WouldBlock};
        match self.try_lock() {
            Ok(mut value) => Some(act(&mut value)),
            Err(Poisoned(error)) => Some(act(&mut error.into_inner())),
            Err(WouldBlock) => None,
        }
    }
}
