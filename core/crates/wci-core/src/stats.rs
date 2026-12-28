//! What containers use, and what runs in them: `docker stats` and `docker top`.

use crate::api::{ApiError, JSON, Response, Result, json_line};
use crate::container::{Container, Phase};
use crate::host::{ProcessInfo, Runtime, Usage};
use crate::query::Query;
use crate::{Engine, Host, Time, config};
use futures::stream::{self, StreamExt};
use std::rc::Rc;
use std::time::Duration;
use wci_api::containers::{
    BlkioEntry, BlkioStats, CpuStats, CpuUsage, MemoryStats, NetworkStats, PidsStats, Processes,
    Stats,
};

/// How often clients get new numbers, as in Docker.
const INTERVAL: Duration = Duration::from_secs(1);
const SECOND: u64 = 1_000_000_000;

impl<H: Host> Engine<H> {
    // --- docker stats

    pub(crate) async fn stats(
        &self,
        container: Rc<Container<H>>,
        query: &Query,
    ) -> Result<Response> {
        let goes_on = query.text("stream").is_none_or(|_| query.flag("stream"));
        // The first line has nothing before it, so nobody can tell from it how busy a container is.
        let is_running = container.process.borrow().is_some();
        let skips_first = !goes_on && !query.flag("one-shot") && is_running;
        let mut last = self.measure(&container).await?;
        if skips_first {
            self.pause_between(&container).await;
            last = after(&last, self.measure(&container).await?);
        }
        if !goes_on {
            return Ok(Response::json(200, &last));
        }
        let first = stream::iter([Ok(json_line(&last))]);
        let rest = stream::unfold(
            (self.clone(), container, last),
            |(engine, container, last)| async move {
                engine.pause_between(&container).await;
                if !engine.containers.borrow().contains_key(&container.id) {
                    return None;
                }
                let next = match engine.measure(&container).await {
                    Ok(next) => after(&last, next),
                    Err(error) => return Some((Err(error.message), (engine, container, last))),
                };
                Some((Ok(json_line(&next)), (engine, container, next)))
            },
        );
        Ok(Response::stream(200, JSON, first.chain(rest).boxed_local()))
    }

    /// Waits for the next line, but not after the container is gone.
    async fn pause_between(&self, container: &Container<H>) {
        let is_gone = || (!self.containers.borrow().contains_key(&container.id)).then_some(());
        self.within(INTERVAL, container.changed.until(is_gone)).await;
    }

    /// What a container has used until now. If it does not run, all numbers are missing.
    async fn measure(&self, container: &Container<H>) -> Result<Stats> {
        let mut stats = Stats {
            id: container.id.clone(),
            name: format!("/{}", container.name()),
            os_type: "linux".into(),
            read: Time::NEVER,
            preread: Time::NEVER,
            ..Stats::default()
        };
        if !matches!(container.phase(), Phase::Running | Phase::Paused) {
            return Ok(stats);
        }
        let usage = match self.host.runtime().usage(&container.id).await {
            // It has ended at this moment.
            Err(_) if !matches!(container.phase(), Phase::Running | Phase::Paused) => {
                return Ok(stats);
            }
            usage => usage?,
        };
        let Usage { cpu_time, disk, networks, memory, threads } = usage;
        let resources = self.resources();
        let cpus = resources.cpus;
        stats.read = self.now();
        stats.cpu_stats = CpuStats {
            cpu_usage: CpuUsage {
                total_usage: cpu_time,
                usage_in_kernelmode: 0,
                usage_in_usermode: cpu_time,
            },
            // Clients compare this with the line before, so any beginning is fine.
            system_cpu_usage: Some(stats.read.0.wrapping_mul(cpus.into())),
            online_cpus: Some(cpus),
            ..CpuStats::default()
        };
        let limits = config::limits(&container.definition().host_config);
        let memory_limit = match (limits.memory, self.configured_limits.get()) {
            (Some(cap), Some(budget)) => cap.min(budget.memory),
            (Some(cap), None) => cap,
            (None, _) => resources.memory,
        };
        stats.memory_stats = MemoryStats {
            usage: Some(memory),
            limit: Some(memory_limit),
            ..MemoryStats::default()
        };
        stats.pids_stats =
            PidsStats { current: Some(threads), limit: Some(limits.threads.unwrap_or(u64::MAX)) };
        let traffic = networks.iter().enumerate().map(|(at, network)| {
            let numbers = NetworkStats {
                rx_bytes: network.received.bytes,
                rx_packets: network.received.packets,
                tx_bytes: network.sent.bytes,
                tx_packets: network.sent.packets,
                ..NetworkStats::default()
            };
            (format!("eth{at}"), numbers)
        });
        stats.networks = (!networks.is_empty()).then_some(traffic.collect());
        if disk.read + disk.written > 0 {
            let entry = |op: &str, value| BlkioEntry { op: op.into(), value, ..<_>::default() };
            let entries = vec![entry("read", disk.read), entry("write", disk.written)];
            stats.blkio_stats =
                BlkioStats { io_service_bytes_recursive: Some(entries), ..<_>::default() };
        }
        Ok(stats)
    }

    // --- docker top

    pub(crate) async fn top(&self, container: &Container<H>, query: &Query) -> Result<Response> {
        let columns = columns(query.text("ps_args").unwrap_or("-ef"))?;
        if !container.phase().is_active() {
            return Err(ApiError::conflict(format!("container {} is not running", container.id)));
        }
        let mut processes = self.host.runtime().processes(&container.id).await?;
        // Those that have ended and that nobody has waited for. Docker leaves them out as well.
        processes.retain(|process| process.state != "Z");
        let context = Context { now: self.now(), memory: self.resources().memory };
        let rows = processes.iter().map(|process| {
            columns.iter().map(|column| (column.value)(process, &context)).collect()
        });
        let titles = columns.iter().map(|column| column.title.into()).collect();
        Ok(Response::json(200, &Processes { processes: rows.collect(), titles }))
    }
}

/// Puts the numbers of the line before into a line.
fn after(last: &Stats, mut next: Stats) -> Stats {
    // The two system clocks have different multipliers across a quota change.
    if last.cpu_stats.online_cpus != next.cpu_stats.online_cpus {
        return next;
    }
    next.precpu_stats = last.cpu_stats.clone();
    next.preread = last.read;
    next
}

/// What the columns need to know besides the program.
struct Context {
    now: Time,
    memory: u64,
}

struct Column {
    /// How `ps -o` calls it.
    names: &'static [&'static str],
    title: &'static str,
    value: fn(&ProcessInfo, &Context) -> String,
}

const COLUMNS: &[Column] = &[
    Column { names: &["pid"], title: "PID", value: |it, _| it.pid.to_string() },
    Column { names: &["ppid"], title: "PPID", value: |it, _| it.parent.to_string() },
    Column { names: &["user", "euser", "uname"], title: "USER", value: user },
    Column { names: &["ruser"], title: "RUSER", value: user },
    Column { names: &["uid", "euid"], title: "UID", value: |it, _| it.uid.to_string() },
    Column { names: &["c"], title: "C", value: |it, context| cpu(it, context).to_string() },
    Column {
        names: &["pcpu", "%cpu"],
        title: "%CPU",
        value: |it, context| format!("{:.1}", share_of_cpu(it, context)),
    },
    Column {
        names: &["pmem", "%mem"],
        title: "%MEM",
        value: |it, context| {
            format!("{:.1}", it.memory as f64 * 100.0 / context.memory.max(1) as f64)
        },
    },
    // Every byte of its memory is really there, so both are the same.
    Column { names: &["vsz", "vsize"], title: "VSZ", value: kilobytes },
    Column { names: &["rss", "rssize", "rsz"], title: "RSS", value: kilobytes },
    Column { names: &["tty", "tt", "tname"], title: "TTY", value: terminal },
    Column { names: &["stat"], title: "STAT", value: |it, _| it.state.clone() },
    Column { names: &["s", "state"], title: "S", value: |it, _| it.state.clone() },
    Column { names: &["stime"], title: "STIME", value: started },
    Column { names: &["start_time", "bsdstart"], title: "START", value: started },
    Column {
        names: &["time", "cputime"],
        title: "TIME",
        value: |it, _| in_hours(it.cpu_time / SECOND),
    },
    Column {
        names: &["etime"],
        title: "ELAPSED",
        value: |it, context| {
            let time = in_hours(age(it, context) as u64);
            time.strip_prefix("00:").map(str::to_owned).unwrap_or(time)
        },
    },
    Column { names: &["comm", "ucmd", "ucomm"], title: "COMMAND", value: name },
    Column { names: &["cmd"], title: "CMD", value: command },
    Column { names: &["args", "command"], title: "COMMAND", value: command },
];

/// The columns that Docker has without any options. The first one is called `UID`, and has names.
const FULL: &[Column] = &[
    Column { names: &[], title: "UID", value: user },
    Column { names: &[], title: "PID", value: |it, _| it.pid.to_string() },
    Column { names: &[], title: "PPID", value: |it, _| it.parent.to_string() },
    Column { names: &[], title: "C", value: |it, context| cpu(it, context).to_string() },
    Column { names: &[], title: "STIME", value: started },
    Column { names: &[], title: "TTY", value: terminal },
    Column { names: &[], title: "TIME", value: |it, _| in_hours(it.cpu_time / SECOND) },
    Column { names: &[], title: "CMD", value: command },
];

/// The time looks different with `aux`.
const SHORT_TIME: Column = Column {
    names: &[],
    title: "TIME",
    value: |it, _| format!("{}:{:02}", it.cpu_time / SECOND / 60, it.cpu_time / SECOND % 60),
};

/// Docker passes these options to the PC's `ps`. wci knows the usual ones.
fn columns(options: &str) -> Result<Vec<&'static Column>> {
    let find = |name: &str| {
        let name = name.trim().to_ascii_lowercase();
        COLUMNS.iter().find(|column| column.names.contains(&name.as_str())).ok_or_else(|| {
            ApiError::internal(format!("ps: unknown user-defined format specifier \"{name}\""))
        })
    };
    let words: Vec<&str> = options.split_whitespace().collect();
    match words[..] {
        ["-ef" | "-fe" | "-eF" | "-f" | "f"] | ["-e", "-f"] => Ok(FULL.iter().collect()),
        ["aux" | "-aux" | "axu" | "auxw" | "auxww"] => {
            let names = ["user", "pid", "%cpu", "%mem", "vsz", "rss", "tty", "stat", "start_time"];
            let mut columns = names.map(find).into_iter().collect::<Result<Vec<_>>>()?;
            columns.extend([&SHORT_TIME, find("command")?]);
            Ok(columns)
        }
        _ => {
            // `-o pid,cmd`, `-eo pid,cmd` and `-o pid -o cmd`.
            let mut words = words.into_iter();
            let mut found = Vec::new();
            while let Some(word) = words.next() {
                let names = match word.strip_prefix('-').and_then(|word| word.split_once('o')) {
                    Some(("" | "e" | "A" | "ax", "")) => words.next().unwrap_or_default(),
                    Some(("", names)) => names,
                    None if ["-e", "-A", "ax"].contains(&word) => continue,
                    _ => {
                        return Err(ApiError::invalid(format!(
                            "ps {options} is not supported: wci knows -ef, aux and -o with a list"
                        )));
                    }
                };
                for name in names.split(',') {
                    found.push(find(name)?);
                }
            }
            if !found.iter().any(|column| column.title == "PID") {
                // Docker's words. It needs the number to find the container's programs.
                return Err(ApiError::internal("Couldn't find PID field in ps output"));
            }
            Ok(found)
        }
    }
}

fn user(process: &ProcessInfo, _: &Context) -> String {
    user_name(process.uid)
}

/// The PC does not know the other users of a container.
fn user_name(uid: u32) -> String {
    if uid == 0 { "root".into() } else { uid.to_string() }
}

fn terminal(process: &ProcessInfo, _: &Context) -> String {
    process.terminal.clone().unwrap_or_else(|| "?".into())
}

fn command(process: &ProcessInfo, _: &Context) -> String {
    command_of(process)
}

/// The arguments on one line, as Docker shows them: with one space between any two words. If
/// there are none, this is what `ps` shows.
pub(crate) fn command_of(process: &ProcessInfo) -> String {
    let words: Vec<_> = process.args.iter().flat_map(|arg| arg.split_whitespace()).collect();
    if !words.is_empty() {
        return words.join(" ");
    }
    let end = if process.state == "Z" { " <defunct>" } else { "" };
    format!("[{}]{end}", process.name)
}

fn name(process: &ProcessInfo, _: &Context) -> String {
    process.name.clone()
}

fn kilobytes(process: &ProcessInfo, _: &Context) -> String {
    (process.memory / 1024).to_string()
}

fn start(process: &ProcessInfo) -> Time {
    Time((process.started * 1e6) as u64)
}

/// How long the program has been running, in seconds.
fn age(process: &ProcessInfo, context: &Context) -> f64 {
    context.now.since(start(process)).as_secs_f64()
}

fn share_of_cpu(process: &ProcessInfo, context: &Context) -> f64 {
    process.cpu_time as f64 / SECOND as f64 * 100.0 / age(process, context).max(0.01)
}

fn cpu(process: &ProcessInfo, context: &Context) -> u64 {
    share_of_cpu(process, context) as u64
}

/// The time of day if that was today, and otherwise the day, such as `Dec23`.
fn started(process: &ProcessInfo, context: &Context) -> String {
    // For example `2026-12-23T14:16:52Z`.
    let text = start(process).json();
    if text.get(..10) == context.now.json().get(..10) {
        return text.get(11..16).unwrap_or_default().into();
    }
    const MONTHS: &str = "JanFebMarAprMayJunJulAugSepOctNovDec";
    let month = text.get(5..7).and_then(|month| month.parse::<usize>().ok()).unwrap_or(1);
    let month = MONTHS.get(month * 3 - 3..month * 3).unwrap_or_default();
    format!("{month}{}", text.get(8..10).unwrap_or_default())
}

fn in_hours(seconds: u64) -> String {
    format!("{:02}:{:02}:{:02}", seconds / 3600, seconds / 60 % 60, seconds % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process(state: &str, args: &[&str]) -> ProcessInfo {
        ProcessInfo {
            pid: 7,
            parent: 1,
            name: "a-very-long-pro".into(),
            uid: 33,
            state: state.into(),
            started: 1_798_064_211_999.75,
            cpu_time: 65_200_000_000,
            memory: 3 << 20,
            threads: 1,
            terminal: None,
            args: args.iter().map(|&arg| arg.into()).collect(),
            listening: Vec::new(),
        }
    }

    #[test]
    fn puts_a_command_on_one_line() {
        let args = ["sh", "-c", "echo  two\nsleep 1;", "", "x"];
        assert_eq!(command_of(&process("S", &args)), "sh -c echo two sleep 1; x");
        assert_eq!(command_of(&process("S", &[])), "[a-very-long-pro]");
        assert_eq!(command_of(&process("Z", &[])), "[a-very-long-pro] <defunct>");
    }

    fn row(options: &str) -> Vec<(String, String)> {
        let process = process("S", &["/usr/bin/a-very-long-program-name", "-x"]);
        let context = Context { now: Time(1_798_064_862 * SECOND), memory: 100 << 20 };
        let columns = columns(options).unwrap();
        columns.iter().map(|it| (it.title.into(), (it.value)(&process, &context))).collect()
    }

    fn joined(row: &[(String, String)]) -> (String, String) {
        let part = |of: fn(&(String, String)) -> &String| {
            row.iter().map(|cell| of(cell).as_str()).collect::<Vec<_>>().join("|")
        };
        (part(|cell| &cell.0), part(|cell| &cell.1))
    }

    #[test]
    fn knows_the_usual_options_of_ps() {
        let program = "/usr/bin/a-very-long-program-name -x";
        for options in ["-ef", "-e -f"] {
            let (titles, values) = joined(&row(options));
            assert_eq!(titles, "UID|PID|PPID|C|STIME|TTY|TIME|CMD");
            assert_eq!(values, format!("33|7|1|10|22:16|?|00:01:05|{program}"));
        }
        let (titles, values) = joined(&row("aux"));
        assert_eq!(titles, "USER|PID|%CPU|%MEM|VSZ|RSS|TTY|STAT|START|TIME|COMMAND");
        assert_eq!(values, format!("33|7|10.0|3.0|3072|3072|?|S|22:16|1:05|{program}"));
        let (titles, values) = joined(&row("-eo pid,etime -o comm"));
        assert_eq!(titles, "PID|ELAPSED|COMMAND");
        assert_eq!(values, "7|10:50|a-very-long-pro");
    }

    #[test]
    fn refuses_the_others() {
        for (options, expected) in [
            ("-o ppid", "Couldn't find PID field in ps output"),
            ("-o pid,foo", "ps: unknown user-defined format specifier \"foo\""),
            ("--forest", "ps --forest is not supported"),
            ("-p 1", "ps -p 1 is not supported"),
        ] {
            let error = columns(options).map(|_| ()).unwrap_err();
            assert!(error.message.starts_with(expected), "{options}: {}", error.message);
        }
    }
}
