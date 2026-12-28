//! A program in a container as the engine sees it, tracking received output bytes for lossless
//! reattachment across Suspend and Resume.

use crate::host::{Output, Process};
use serde::{Deserialize, Serialize};
use std::cell::Cell;
use std::ops::Deref;

/// Wraps a [`Process`] and records how many output bytes the engine has already processed across
/// both stdout and stderr. After a resume, any already-processed prefix reported by the machine is
/// skipped without duplication.
pub(crate) struct Running<P> {
    process: P,
    /// Total bytes across stdout and stderr already handled by the engine.
    received: Cell<u64>,
}

/// Stable identity of a running program persisted inside an engine checkpoint.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeptProgram {
    pub run: u32,
    pub pid: u32,
    pub received: u64,
}

impl KeptProgram {
    pub fn new(program: &Running<impl Process>) -> Self {
        KeptProgram { run: program.run(), pid: program.pid(), received: program.received() }
    }
}

impl<P: Process> Running<P> {
    pub fn new(process: P, received: u64) -> Self {
        Running { process, received: Cell::new(received) }
    }

    pub fn received(&self) -> u64 {
        self.received.get()
    }

    /// Marks output up to byte offset `end` as processed by the engine.
    pub fn has_received(&self, end: u64) {
        if end > self.received.get() {
            self.received.set(end);
        }
    }

    /// Waits for the next piece of output that the engine has not processed yet.
    pub async fn output(&self) -> Option<Output> {
        loop {
            let mut output = self.process.output().await?;
            let known = self.received.get().saturating_sub(output.at);
            if known < output.data.len() as u64 {
                output.data.drain(..known as usize);
                output.at += known;
                return Some(output);
            }
        }
    }
}

impl<P> Deref for Running<P> {
    type Target = P;

    fn deref(&self) -> &P {
        &self.process
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{Exit, Stream, TerminalSize};
    use futures::executor::block_on;
    use std::cell::RefCell;
    use std::collections::VecDeque;

    struct FakeProcess {
        run: u32,
        pid: u32,
        pieces: RefCell<VecDeque<Output>>,
    }

    impl Process for FakeProcess {
        fn pid(&self) -> u32 {
            self.pid
        }

        fn run(&self) -> u32 {
            self.run
        }

        async fn output(&self) -> Option<Output> {
            self.pieces.borrow_mut().pop_front()
        }

        async fn input(&self, _: Vec<u8>) {}
        async fn end_input(&self) {}
        async fn signal(&self, _: u8) {}
        async fn resize(&self, _: TerminalSize) {}
        async fn exit(&self) -> Exit {
            Exit::default()
        }
    }

    #[test]
    fn skips_already_received_output_after_resume() {
        let process = FakeProcess {
            run: 7,
            pid: 42,
            pieces: RefCell::new(VecDeque::from([
                Output { stream: Stream::Stdout, data: b"hello ".to_vec(), at: 0 },
                Output { stream: Stream::Stdout, data: b"world!".to_vec(), at: 6 },
                Output { stream: Stream::Stderr, data: b"next".to_vec(), at: 12 },
            ])),
        };
        let running = Running::new(process, 8);
        assert_eq!(KeptProgram::new(&running), KeptProgram { run: 7, pid: 42, received: 8 });
        let first = block_on(running.output()).unwrap();
        assert_eq!(first, Output { stream: Stream::Stdout, data: b"rld!".to_vec(), at: 8 });
        running.has_received(first.at + first.data.len() as u64);
        assert_eq!(running.received(), 12);
        let second = block_on(running.output()).unwrap();
        assert_eq!(second, Output { stream: Stream::Stderr, data: b"next".to_vec(), at: 12 });
        running.has_received(second.at + second.data.len() as u64);
        assert!(block_on(running.output()).is_none());
    }
}
