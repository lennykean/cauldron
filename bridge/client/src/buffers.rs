//! Memory for connections.
//!
//! smoltcp takes the buffers of a connection when it opens, and they cannot grow later. A large one
//! makes a connection fast: it can never have more data on its way than fits. So the first ones get
//! a lot, and the more connections there are, the less a new one gets. That keeps the sum small,
//! even if nobody reads from any of them.
//!
//! Most of this memory only exists on paper. It comes straight from the browser, and the system
//! provides each page when something is written there for the first time. That is also why nothing
//! here fills a buffer with zeros, which `vec![0; size]` does on wasm.

struct Size {
    /// How many connections can have this size at the same time.
    connections: usize,
    receive: usize,
    send: usize,
}

/// 2048 connections in all, which is the bridge's own limit, and 456 MB.
const SIZES: [Size; 3] = [
    Size {
        connections: 64,
        receive: 1024 * 1024,
        send: 512 * 1024,
    },
    Size {
        connections: 448,
        receive: 256 * 1024,
        send: 128 * 1024,
    },
    Size {
        connections: 1536,
        receive: 64 * 1024,
        send: 64 * 1024,
    },
];

/// The two buffers of one connection. Give them back when it is over.
pub struct Buffers {
    start: *mut u8,
    /// An index into `SIZES`.
    size: usize,
}

impl Buffers {
    /// The memory for receiving and for sending.
    ///
    /// # Safety
    ///
    /// Nothing may use the result of an earlier call any more, and nothing may use this one after
    /// the buffers were given back.
    pub unsafe fn split(&mut self) -> (&'static mut [u8], &'static mut [u8]) {
        let Size { receive, send, .. } = SIZES[self.size];
        // SAFETY: `Pool::take` has set aside this many bytes, for this connection alone. All of
        // them have a value: they are zero, or left over from an earlier connection.
        unsafe {
            (
                std::slice::from_raw_parts_mut(self.start, receive),
                std::slice::from_raw_parts_mut(self.start.add(receive), send),
            )
        }
    }
}

#[derive(Default)]
pub struct Pool {
    /// Buffers that were given back, by size. The last ones are used first, because the system has
    /// already provided their memory.
    free: [Vec<Buffers>; SIZES.len()],
    made: [usize; SIZES.len()],
}

impl Pool {
    /// Returns the largest buffers that are left, or `None` if there are too many connections.
    pub fn take(&mut self) -> Option<Buffers> {
        for (
            size,
            Size {
                connections,
                receive,
                send,
            },
        ) in SIZES.iter().enumerate()
        {
            if let Some(buffers) = self.free[size].pop() {
                return Some(buffers);
            }
            if self.made[size] < *connections {
                let start = new_memory(receive + send)?;
                self.made[size] += 1;
                return Some(Buffers { start, size });
            }
        }
        None
    }

    pub fn give_back(&mut self, buffers: Buffers) {
        self.free[buffers.size].push(buffers);
    }
}

/// Asks for memory that is never returned.
#[cfg(target_arch = "wasm32")]
fn new_memory(size: usize) -> Option<*mut u8> {
    const PAGE: usize = 64 * 1024;
    let page = core::arch::wasm32::memory_grow(0, size.div_ceil(PAGE));
    (page != usize::MAX).then(|| (page * PAGE) as *mut u8)
}

#[cfg(not(target_arch = "wasm32"))]
fn new_memory(size: usize) -> Option<*mut u8> {
    Some(vec![0; size].leak().as_mut_ptr())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_connections_get_the_most() {
        let mut pool = Pool::default();
        let mut all: Vec<Buffers> = std::iter::from_fn(|| pool.take()).collect();
        assert_eq!(all.len(), 2048);
        let mut sizes = Vec::new();
        for buffers in &mut all {
            // SAFETY: nothing else uses these buffers.
            let (receive, send) = unsafe { buffers.split() };
            sizes.push(receive.len() + send.len());
        }
        assert!(sizes.is_sorted_by(|a, b| a >= b));
        assert_eq!(sizes.iter().sum::<usize>(), 456 * 1024 * 1024);

        // What comes back is used again, and the largest first.
        pool.give_back(all.pop().unwrap());
        pool.give_back(all.remove(0));
        assert_eq!(pool.take().unwrap().size, 0);
        assert_eq!(pool.take().unwrap().size, 2);
        assert!(pool.take().is_none());
    }
}
