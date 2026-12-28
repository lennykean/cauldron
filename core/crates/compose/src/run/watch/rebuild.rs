//! Lets services wait until their images are built again. A change while that goes on does not start
//! a second build next to the first one.

use futures::future::{Either, select};
use std::cell::RefCell;
use std::collections::BTreeSet;
use std::pin::pin;
use wci_core::Watch;

#[derive(Default)]
pub struct Queue {
    waiting: RefCell<BTreeSet<String>>,
    /// Those that are being built.
    active: RefCell<BTreeSet<String>>,
    changed: Watch,
}

impl Queue {
    pub fn add(&self, services: impl IntoIterator<Item = String>) {
        self.waiting.borrow_mut().extend(services);
        self.changed.notify();
    }

    /// Whether the next build has a service, and will see all changes that there have been.
    pub fn is_waiting(&self, service: &str) -> bool {
        self.waiting.borrow().contains(service)
    }

    /// Whether a service is being built. The build does not see changes that come now.
    pub fn is_active(&self, service: &str) -> bool {
        self.active.borrow().contains(service)
    }

    /// Builds whatever is added, all that waits at once. Never ends. Dropping the future of a build
    /// has to stop it.
    pub async fn work<F: Future<Output = ()>>(&self, build: impl Fn(BTreeSet<String>) -> F) {
        loop {
            let next = || {
                let services = self.waiting.take();
                (!services.is_empty()).then_some(services)
            };
            let services = self.changed.until(next).await;
            *self.active.borrow_mut() = services.clone();
            let is_old = || {
                let (waiting, active) = (self.waiting.borrow(), self.active.borrow());
                (!waiting.is_disjoint(&active)).then_some(())
            };
            let was_given_up = {
                let (work, news) = (pin!(build(services)), pin!(self.changed.until(is_old)));
                matches!(select(work, news).await, Either::Right(_))
            };
            let active = self.active.take();
            if was_given_up {
                // Somebody has changed the files of a service since the build has begun. The images
                // of the others are not there either.
                self.waiting.borrow_mut().extend(active);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::channel::oneshot;
    use futures::executor::LocalPool;
    use futures::task::LocalSpawnExt;
    use std::rc::Rc;

    type Builds = Rc<RefCell<Vec<(Vec<String>, oneshot::Sender<()>)>>>;

    /// Runs a queue whose builds end when the test says so.
    struct Test {
        queue: Rc<Queue>,
        builds: Builds,
        pool: LocalPool,
    }

    impl Test {
        fn new() -> Test {
            let (queue, builds, pool) =
                (Rc::<Queue>::default(), Builds::default(), LocalPool::new());
            let (own, all) = (queue.clone(), builds.clone());
            let work = async move {
                let build = |services: BTreeSet<String>| {
                    let (sender, receiver) = oneshot::channel();
                    all.borrow_mut().push((services.into_iter().collect(), sender));
                    async move {
                        // It does not matter how it ends.
                        let _ = receiver.await;
                    }
                };
                own.work(build).await;
            };
            pool.spawner().spawn_local(work).unwrap();
            Test { queue, builds, pool }
        }

        fn add(&mut self, services: &[&str]) {
            self.queue.add(services.iter().map(|name| name.to_string()));
            self.pool.run_until_stalled();
        }

        /// The services of the newest build, and how many builds there have been.
        fn newest(&self) -> (String, usize) {
            let builds = self.builds.borrow();
            (builds.last().unwrap().0.join(" "), builds.len())
        }

        fn end_build(&mut self) {
            let (_, sender) = self.builds.borrow_mut().pop().unwrap();
            let _ = sender.send(());
            self.builds.borrow_mut().push((Vec::new(), oneshot::channel().0));
            self.pool.run_until_stalled();
        }
    }

    #[test]
    fn builds_what_has_changed_in_the_meantime_afterwards() {
        let mut test = Test::new();
        test.add(&["a"]);
        assert_eq!(test.newest(), ("a".into(), 1));
        assert!(test.queue.is_active("a") && !test.queue.is_waiting("a"));
        test.add(&["b"]);
        test.add(&["c"]);
        assert_eq!(test.newest(), ("a".into(), 1));
        assert!(test.queue.is_waiting("b"));
        test.end_build();
        assert_eq!(test.newest(), ("b c".into(), 2));
        test.end_build();
        assert!(!test.queue.is_waiting("b") && !test.queue.is_active("b"));
    }

    #[test]
    fn starts_again_when_a_build_is_old() {
        let mut test = Test::new();
        test.add(&["a", "b"]);
        test.add(&["b", "c"]);
        assert_eq!(test.newest(), ("a b c".into(), 2));
        // Nobody waits for the first one any more.
        assert!(test.builds.borrow()[0].1.is_canceled());
    }
}
