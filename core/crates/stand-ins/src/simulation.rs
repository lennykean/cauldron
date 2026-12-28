use crate::{MemoryStorage, Shelf, StandInImages, StandInRuntime, StandInVault};
use futures::executor::{LocalPool, LocalSpawner};
use futures::future::LocalBoxFuture;
use futures::task::{ArcWake, LocalSpawnExt, waker};
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::pin::{Pin, pin};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Context, Poll, Waker};
use std::time::Duration;
use wci_core::host::{Clock, Host};
use wci_core::{Engine, OpenOutcome, Settings, StartMode, Time};

/// A clock that only moves when [`Simulation::run`] moves it.
#[derive(Clone)]
pub struct VirtualClock(Rc<ClockState>);

struct ClockState {
    now: Cell<u64>,
    /// By the time when they are due. The second number keeps them apart.
    timers: RefCell<BTreeMap<(u64, u64), Waker>>,
    next_timer: Cell<u64>,
}

/// 2026-01-01.
const START: u64 = 1_767_225_600_000_000_000;

impl VirtualClock {
    fn new() -> Self {
        VirtualClock(Rc::new(ClockState {
            now: Cell::new(START),
            timers: RefCell::default(),
            next_timer: Cell::default(),
        }))
    }

    /// Moves on to the next timer. Returns false if there is none.
    fn advance(&self) -> bool {
        let timer = self.0.timers.borrow_mut().pop_first();
        let Some(((time, _), waker)) = timer else { return false };
        self.0.now.set(self.0.now.get().max(time));
        waker.wake();
        true
    }
}

struct Sleep {
    clock: Rc<ClockState>,
    key: (u64, u64),
}

impl Future for Sleep {
    type Output = ();

    fn poll(self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<()> {
        if self.clock.now.get() >= self.key.0 {
            return Poll::Ready(());
        }
        self.clock.timers.borrow_mut().insert(self.key, context.waker().clone());
        Poll::Pending
    }
}

impl Drop for Sleep {
    fn drop(&mut self) {
        self.clock.timers.borrow_mut().remove(&self.key);
    }
}

impl Clock for VirtualClock {
    fn now(&self) -> Time {
        Time(self.0.now.get())
    }

    async fn sleep(&self, time: Duration) {
        // Always takes some time, so that a loop that only sleeps does not stop the clock.
        let time = (time.as_nanos() as u64).max(1000);
        let number = self.0.next_timer.replace(self.0.next_timer.get() + 1);
        Sleep { clock: self.0.clone(), key: (self.0.now.get() + time, number) }.await;
    }
}

/// Runs engines with the stand-ins, on one thread and with a virtual clock.
pub struct Simulation {
    pool: RefCell<LocalPool>,
    pub clock: VirtualClock,
    pub storage: MemoryStorage,
    runtime: RefCell<Rc<StandInRuntime<VirtualClock>>>,
    images: Rc<StandInImages<VirtualClock>>,
    vault: Rc<StandInVault>,
    shelf: Shelf,
    random: Rc<Cell<u64>>,
    warnings: Rc<RefCell<Vec<String>>>,
}

#[derive(Clone)]
pub struct SimulationHost {
    clock: VirtualClock,
    storage: MemoryStorage,
    runtime: Rc<StandInRuntime<VirtualClock>>,
    images: Rc<StandInImages<VirtualClock>>,
    vault: Rc<StandInVault>,
    spawner: LocalSpawner,
    random: Rc<Cell<u64>>,
    warnings: Rc<RefCell<Vec<String>>>,
}

impl Host for SimulationHost {
    type Runtime = StandInRuntime<VirtualClock>;
    type Images = StandInImages<VirtualClock>;
    type Storage = MemoryStorage;
    type Vault = StandInVault;
    type Clock = VirtualClock;

    fn runtime(&self) -> &Self::Runtime {
        &self.runtime
    }

    fn images(&self) -> &Self::Images {
        &self.images
    }

    fn storage(&self) -> &Self::Storage {
        &self.storage
    }

    fn vault(&self) -> &Self::Vault {
        &self.vault
    }

    fn clock(&self) -> &Self::Clock {
        &self.clock
    }

    fn spawn(&self, task: LocalBoxFuture<'static, ()>) {
        // Fails only when the simulation has ended.
        let _ = self.spawner.spawn_local(task);
    }

    /// Always the same numbers, so that a test does the same thing each time.
    fn random(&self, buffer: &mut [u8]) {
        for byte in buffer {
            let mut state = self.random.get();
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            self.random.set(state);
            *byte = (state >> 32) as u8;
        }
    }

    fn warn(&self, message: &str) {
        self.warnings.borrow_mut().push(message.into());
    }
}

impl Default for Simulation {
    fn default() -> Self {
        Self::new()
    }
}

impl Simulation {
    pub fn new() -> Self {
        Self::with_storage(MemoryStorage::default())
    }

    pub fn with_storage(storage: MemoryStorage) -> Self {
        let clock = VirtualClock::new();
        let (pool, shelf) = (LocalPool::new(), Shelf::default());
        let present = ["docker.io/library/alpine:3.20.5", "docker.io/cauldron/everything:1"];
        Simulation {
            runtime: RefCell::new(Rc::new(runtime(&clock, &shelf, &pool))),
            images: Rc::new(StandInImages::new(clock.clone(), shelf.clone(), &present)),
            vault: Rc::default(),
            shelf,
            pool: RefCell::new(pool),
            storage,
            clock,
            random: Rc::new(Cell::new(0x2545_f491_4f6c_dd1d)),
            warnings: Rc::default(),
        }
    }

    pub fn images(&self) -> &StandInImages<VirtualClock> {
        &self.images
    }

    pub fn runtime(&self) -> Rc<StandInRuntime<VirtualClock>> {
        self.runtime.borrow().clone()
    }

    pub fn vault(&self) -> Rc<StandInVault> {
        self.vault.clone()
    }

    /// What the engine has reported since the last call.
    pub fn warnings(&self) -> Vec<String> {
        self.warnings.take()
    }

    pub fn host(&self) -> SimulationHost {
        SimulationHost {
            clock: self.clock.clone(),
            storage: self.storage.clone(),
            runtime: self.runtime(),
            images: self.images.clone(),
            vault: self.vault.clone(),
            spawner: self.pool.borrow().spawner(),
            random: self.random.clone(),
            warnings: self.warnings.clone(),
        }
    }

    pub fn open(&self) -> Engine<SimulationHost> {
        self.open_with(Settings::default())
    }

    pub fn open_with(&self, settings: Settings) -> Engine<SimulationHost> {
        let engine = self.run(Engine::open(self.host(), settings));
        engine.unwrap_or_else(|error| panic!("the engine does not start: {error}"))
    }

    pub fn open_with_mode(
        &self,
        settings: Settings,
        mode: StartMode,
    ) -> Result<(Option<Engine<SimulationHost>>, OpenOutcome), String> {
        self.run(Engine::open_with_mode(self.host(), settings, mode))
    }

    /// As if the browser had been killed and started again. Only the storage and the volumes are left.
    /// Whoever still has the old engine must not use it any more.
    pub fn kill_browser(&self) {
        let pool = LocalPool::new();
        let next = runtime(&self.clock, &self.shelf, &pool);
        next.keep_volumes_of(&self.runtime());
        *self.runtime.borrow_mut() = Rc::new(next);
        *self.pool.borrow_mut() = pool; // This drops all tasks.
        self.storage.close_everything();
    }

    /// Runs everything until `future` is ready. Whenever everybody waits, the clock jumps ahead.
    pub fn run<T>(&self, future: impl Future<Output = T>) -> T {
        struct Flag(AtomicBool);
        impl ArcWake for Flag {
            fn wake_by_ref(flag: &Arc<Self>) {
                flag.0.store(true, Ordering::Relaxed);
            }
        }
        let is_awake = Arc::new(Flag(AtomicBool::new(true)));
        let waker = waker(is_awake.clone());
        let mut context = Context::from_waker(&waker);
        let mut future = pin!(future);
        loop {
            if is_awake.0.swap(false, Ordering::Relaxed)
                && let Poll::Ready(value) = future.as_mut().poll(&mut context)
            {
                return value;
            }
            self.pool.borrow_mut().run_until_stalled();
            if !is_awake.0.load(Ordering::Relaxed) {
                assert!(self.clock.advance(), "everybody waits, and nothing will ever happen");
            }
        }
    }

    /// Lets everything run for a while.
    pub fn pass(&self, time: Duration) {
        self.run(self.clock.sleep(time));
    }
}

fn runtime(clock: &VirtualClock, shelf: &Shelf, pool: &LocalPool) -> StandInRuntime<VirtualClock> {
    let spawner = pool.spawner();
    StandInRuntime::new(clock.clone(), shelf.clone(), move |task| {
        let _ = spawner.spawn_local(task);
    })
}
