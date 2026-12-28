use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;
use wasm_bindgen::prelude::*;
use wci_core::host::Clock;
use wci_core::{Time, Watch};

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = setTimeout)]
    fn set_timeout(callback: &Closure<dyn FnMut()>, milliseconds: i32) -> i32;
    #[wasm_bindgen(js_name = clearTimeout)]
    fn clear_timeout(timer: i32);
}

/// JavaScript's clock. It counts in milliseconds.
#[derive(Clone, Copy)]
pub struct JsClock;

impl Clock for JsClock {
    fn now(&self) -> Time {
        Time(js_sys::Date::now() as u64 * 1_000_000)
    }

    async fn sleep(&self, time: Duration) {
        // Rounded up, because it must not return too early.
        let mut left = time.as_nanos().div_ceil(1_000_000);
        // A timer cannot be longer than about 25 days. Then it would end at once.
        while left > i32::MAX as u128 {
            Timer::start(i32::MAX).end().await;
            left -= i32::MAX as u128;
        }
        Timer::start(left as i32).end().await;
    }
}

struct Timer {
    id: i32,
    state: Rc<State>,
    /// JavaScript calls this, so it has to live as long as the timer.
    _callback: Closure<dyn FnMut()>,
}

#[derive(Default)]
struct State {
    has_ended: Cell<bool>,
    changed: Watch,
}

impl Timer {
    fn start(milliseconds: i32) -> Self {
        let state = Rc::new(State::default());
        let callback = {
            let state = state.clone();
            Closure::new(move || {
                state.has_ended.set(true);
                state.changed.notify();
            })
        };
        Timer { id: set_timeout(&callback, milliseconds), state, _callback: callback }
    }

    async fn end(&self) {
        self.state.changed.until(|| self.state.has_ended.get().then_some(())).await;
    }
}

impl Drop for Timer {
    fn drop(&mut self) {
        clear_timeout(self.id);
    }
}
