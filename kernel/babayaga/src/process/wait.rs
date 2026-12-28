//! What parents learn about their children.

use super::*;

// Options of `waitid`. The others are the same as for `wait`.
/// Children that have ended.
pub const WEXITED: u32 = 4;
/// Leaves the child as it is, so that somebody can wait for it again.
pub const WNOWAIT: u32 = 0x0100_0000;

/// The children that somebody waits for.
#[derive(Clone, Copy)]
pub enum Which {
    Any,
    Process(i32),
    /// This one, and not another one that has the same number later.
    Exactly(Handle),
    Group(i32),
}

impl Which {
    /// How `wait` and `wait4` say it.
    pub fn from_number(caller: &Process, pid: i32) -> Self {
        match pid {
            -1 => Which::Any,
            0 => Which::Group(caller.group.get()),
            1.. => Which::Process(pid),
            _ => Which::Group(pid.wrapping_neg()),
        }
    }

    pub(super) fn includes(self, child: &Process) -> bool {
        match self {
            Which::Any => true,
            Which::Process(pid) => child.pid.get() == pid,
            Which::Exactly(handle) => child.handle() == handle,
            Which::Group(group) => child.group.get() == group,
        }
    }
}

/// What happened to a child.
pub struct Report {
    pub pid: i32,
    pub uid: u32,
    /// The exit code times 256, the signal that has ended it, or one of the two below.
    pub status: i32,
    /// How long it has run, together with the children that it has waited for. Only
    /// complete for a child that has ended.
    pub run_time: Time,
    /// Is this about a thread that the caller debugs? Its status can have more than a signal in
    /// the upper half, see trace.rs.
    pub is_traced: bool,
}

/// With the signal in the upper half.
pub const STOPPED: i32 = 0x7f;
pub const CONTINUED: i32 = 0xffff;

impl Process {
    /// What a parent that asks for these things can learn now.
    fn report(&self, options: u32) -> Option<Report> {
        let status = match (self.state.get(), self.news.get()) {
            (State::Ended, _) if options & WEXITED != 0 => self.status.get(),
            (State::Running, News::Stopped) if options & WUNTRACED != 0 && !self.is_traced_by_parent() => {
                self.stopped_by.get() << 8 | STOPPED
            }
            (State::Running, News::Continued) if options & WCONTINUED != 0 => CONTINUED,
            _ => return None,
        };
        let run_time = self.earlier_run_time.get() + self.run_time_of_children.get();
        Some(Report { pid: self.pid.get(), uid: self.user.lock().uid, status, run_time, is_traced: false })
    }
}

/// Waits until one of the children has something to report, or a thread that the caller debugs.
/// Returns `None` if none has, and `options` say not to wait. If `tell` fails, the caller can
/// still ask again.
pub fn wait(
    thread: &'static Thread,
    which: Which,
    options: u32,
    tell: impl Fn(&Report) -> Result<()>,
) -> Result<Option<Report>> {
    let process = thread.process();
    let mut table = lock();
    loop {
        let mut has_children = false;
        for child in all_in(process.container()).filter(|child| child.parent.get() == process.number()) {
            if child.is_left_to_init.get() || !which.includes(child) {
                continue;
            }
            has_children = true;
            let Some(report) = child.report(options) else { continue };
            tell(&report)?;
            if options & WNOWAIT == 0 {
                child.news.set(News::None);
                if child.state.get() == State::Ended {
                    process.run_time_of_children.set(process.run_time_of_children.get() + report.run_time);
                    child.forget();
                }
            }
            return Ok(Some(report));
        }
        match process.report_traced(which, options) {
            Ok(Some(report)) => {
                tell(&report)?;
                return Ok(Some(report));
            }
            Err(error) if !has_children => return Err(error),
            _ => {}
        }
        if options & WNOHANG != 0 {
            return Ok(None);
        }
        table = table.wait_for_children(thread)?;
    }
}

/// The status of process 1, once the container has ended.
pub fn container_status(container: &Container) -> Option<i32> {
    let _table = lock();
    (container.state.get() == container::State::Ended).then(|| container.status.get())
}
