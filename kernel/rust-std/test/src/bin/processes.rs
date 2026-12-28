//! Other programs: their input and output, environment, how they end, signals, and errors.
//! The program starts itself. The first argument says what to do as a child.
#![feature(process_setsid)]

use std::env;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, Permissions};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::os::unix::process::{CommandExt, ExitStatusExt, parent_id};
use std::process::{self, Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const ME: &str = "/p/processes";

fn main() -> io::Result<()> {
    let arguments: Vec<OsString> = env::args_os().collect();
    let Some(role) = arguments.get(1).and_then(|role| role.to_str()) else { return parent() };
    let number = || arguments[2].to_str().unwrap().parse().unwrap();
    match role {
        "exit" => process::exit(number()),
        "unfinished" => {
            print!("a line without an end");
            process::exit(4);
        }
        "raise" => {
            without_core_file();
            // SAFETY: this only ends the program. On Linux, Rust has a handler for SIGSEGV, which
            // looks for a stack overflow and then lets the program go on.
            unsafe {
                if number() == libc::SIGSEGV {
                    libc::signal(libc::SIGSEGV, libc::SIG_DFL);
                }
                libc::raise(number());
            }
        }
        "abort" => {
            without_core_file();
            process::abort();
        }
        "panic" => {
            without_core_file();
            let nothing: Option<u32> = None;
            nothing.expect("a message with ünïcödé");
        }
        "error" => return File::open("/none").map(drop),
        "arguments" => println!("{arguments:?}"),
        "environment" => env::vars_os().for_each(|(name, value)| println!("  {name:?}={value:?}")),
        "folder" => println!("{:?}", env::current_dir()),
        "ids" => println!("{} {}", process::id(), parent_id()),
        "groups" => groups(),
        "files" => println!("open files: {:?}", open_files()),
        "much" => much_output(number() as usize),
        "backwards" => backwards()?,
        "sleep" => std::thread::sleep(Duration::from_secs(50)),
        "send" => {
            std::thread::sleep(Duration::from_millis(100));
            // SAFETY: the parent waits for this signal.
            unsafe { libc::kill(parent_id() as i32, number()) };
        }
        "handler" => {
            handle(libc::SIGTERM, exit_from_handler);
            println!("ready");
            std::thread::sleep(Duration::from_secs(50));
        }
        "exec" => {
            println!("not found: {}", Command::new("/none").exec());
            println!(
                "then: {}",
                Command::new(ME).args(["environment"]).env_clear().env("AFTER", "exec").exec()
            );
        }
        _ => println!("What is {role}?"),
    }
    Ok(())
}

fn parent() -> io::Result<()> {
    println!("[how a program ends]");
    for code in ["0", "1", "3", "255", "263", "-1"] {
        describe(code, me(&["exit", code]).status()?);
    }
    for signal in [libc::SIGHUP, libc::SIGKILL, libc::SIGSEGV, libc::SIGPIPE, libc::SIGTERM, libc::SIGUSR1] {
        // Rust ignores SIGPIPE, and so do its programs, unless the parent says otherwise.
        describe("signal", me(&["raise", &signal.to_string()]).status()?);
    }
    for role in ["abort", "panic", "error", "unfinished"] {
        let output = me(&[role]).output()?;
        describe(role, output.status);
        println!("{:?} {:?}", text(&output.stdout), without_numbers(&text(&output.stderr)));
    }

    println!("[arguments]");
    print_output(
        me(&["arguments", "", "two words", "new\nline", "\"'\\$HOME*"]).arg(OsStr::from_bytes(b"\xff\xfe")),
    )?;
    print_output(me(&["arguments"]).arg0("another name"))?;
    let long = "x".repeat(100_000);
    println!("{}", me(&["arguments", &long, &long]).output()?.stdout.len());
    print_error("a zero byte", me(&["arguments", "a\0b"]).status());
    print_error("too long", me(&["arguments", &"x".repeat(5_000_000)]).status());

    println!("[environment]");
    print_output(&mut me(&["environment"]))?;
    print_output(me(&["environment"]).env("ADDED", "1").env("TEXT", "changed").env_remove("REMOVED"))?;
    print_output(me(&["environment"]).env_clear().env("ONLY", "this"))?;
    print_output(me(&["environment"]).env_clear())?;

    println!("[folders]");
    fs::create_dir_all("/t/bin/below")?;
    symlink(ME, "/t/bin/tool")?;
    print_output(me(&["folder"]).current_dir("/t/bin"))?;
    print_error("no such folder", me(&["folder"]).current_dir("/none").status());
    print_error("a file", me(&["folder"]).current_dir(ME).status());
    print_output(Command::new("./tool").arg("folder").current_dir("/t/bin"))?;
    print_output(Command::new("../tool").arg("folder").current_dir("/t/bin/below"))?;
    print_error("not in PATH", Command::new("tool").status());
    print_output(Command::new("tool").arg("folder").env("PATH", "/none:/t/bin"))?;
    print_output(Command::new("tool").arg("environment").env("PATH", "/t/bin").env_remove("TEXT"))?;
    print_error("without PATH", Command::new("tool").env_clear().status());
    println!("PATH is still {:?}", env::var("PATH"));

    println!("[errors]");
    fs::write("/t/data", "just text")?;
    print_error("not there", Command::new("/none").status());
    print_error("no name", Command::new("").status());
    print_error("not executable", Command::new("/t/data").status());
    print_error("a folder", Command::new("/t").status());
    print_error("below a file", Command::new("/t/data/x").status());
    fs::set_permissions("/t/data", Permissions::from_mode(0o755))?;
    print_error("not a program", Command::new("/t/data").status());
    fs::write("/t/script", format!("#!{ME} arguments\n"))?;
    fs::set_permissions("/t/script", Permissions::from_mode(0o755))?;
    print_output(Command::new("/t/script").arg("more"))?;

    println!("[input and output]");
    input_and_output()?;

    println!("[waiting]");
    waiting()?;

    println!("[groups]");
    print_output(&mut me(&["groups"]))?;
    print_output(me(&["groups"]).process_group(0))?;
    print_output(me(&["groups"]).setsid(true))?;
    let mut leader = me(&["sleep"]).process_group(0).spawn()?;
    let mut member = me(&["sleep"]).process_group(leader.id() as i32).spawn()?;
    // SAFETY: the two are ours.
    unsafe { libc::kill(-(leader.id() as i32), libc::SIGINT) };
    println!("{} {}", leader.wait()?, member.wait()?);
    print_error("no such group", me(&["groups"]).process_group(999_999).status());

    println!("[another program]");
    print_output(&mut me(&["exec"]))?;

    println!("[signals]");
    signals()
}

fn input_and_output() -> io::Result<()> {
    let output = me(&["much", "300000"]).output()?;
    println!("{} {} {}", output.stdout.len(), output.stderr.len(), output.status);

    let mut child = me(&["backwards"]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn()?;
    let sent: Vec<u8> = (0..1_000_000u32).map(|i| (i % 251) as u8).collect();
    child.stdin.take().unwrap().write_all(&sent)?;
    let output = child.wait_with_output()?;
    println!("{} {}", output.stdout.len(), output.stdout.iter().rev().eq(&sent));

    fs::write("/t/input", "one\ntwo\nthree\n")?;
    me(&["backwards"]).stdin(File::open("/t/input")?).stdout(File::create("/t/output")?).status()?;
    println!("{:?}", fs::read_to_string("/t/output")?);

    let both = File::options().append(true).open("/t/output")?;
    me(&["much", "3"]).stdout(both.try_clone()?).stderr(both).status()?;
    println!("{:?}", fs::read_to_string("/t/output")?);

    println!("{}", me(&["much", "1000"]).stdout(Stdio::null()).stderr(Stdio::null()).status()?);
    print_output(me(&["backwards"]).stdin(Stdio::null()))?;

    // A pipeline.
    let mut first = me(&["much", "100000"]).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let second = me(&["backwards"]).stdin(first.stdout.take().unwrap()).output()?;
    println!("{} {} {}", first.wait()?, second.status, second.stdout.len());

    let (mut reader, writer) = io::pipe()?;
    let mut child = me(&["much", "5"]).stdout(writer.try_clone()?).stderr(writer).spawn()?;
    let mut all = String::new();
    reader.read_to_string(&mut all)?;
    println!("{all:?} {}", child.wait()?);

    let _open = (File::open("/t/input")?, io::pipe()?);
    print_output(&mut me(&["files"]))?;

    // The output that this program has inherited.
    println!("{}", me(&["arguments"]).status()?);

    // A child that ends before it has read everything.
    let mut child = me(&["exit", "0"]).stdin(Stdio::piped()).spawn()?;
    let mut input = child.stdin.take().unwrap();
    child.wait()?;
    print_error("nobody reads", input.write_all(b"text"));
    Ok(())
}

fn waiting() -> io::Result<()> {
    let mut child = me(&["sleep"]).spawn()?;
    println!("{:?}", child.try_wait()?);
    println!("{:?} {}", child.kill(), child.wait()?);
    println!("{:?} {} {:?}", child.try_wait()?, child.wait()?, child.kill());

    let child = me(&["ids"]).stdout(Stdio::piped()).spawn()?;
    let expected = format!("{} {}\n", child.id(), process::id());
    println!("{}", text(&child.wait_with_output()?.stdout) == expected);

    // All at once, and collected in another order.
    let mut children: Vec<Child> =
        (0..12).map(|code| me(&["exit", &code.to_string()]).spawn()).collect::<Result<_, _>>()?;
    let codes: Vec<_> =
        children.iter_mut().rev().map(|child| child.wait().map(|status| status.code())).collect();
    println!("{codes:?}");

    let mut child = me(&["handler"]).stdout(Stdio::piped()).spawn()?;
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line)?;
    // SAFETY: the process is ours.
    unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
    println!("{line:?} {}", child.wait()?);
    Ok(())
}

static SIGNALS: AtomicUsize = AtomicUsize::new(0);

fn signals() -> io::Result<()> {
    let count = || SIGNALS.load(Ordering::Relaxed);
    handle(libc::SIGUSR1, count_signal);
    // SAFETY: the handler only counts. For SIGUSR2, there is no SA_RESTART, so that calls
    // which wait end with EINTR.
    unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = count_signal as *const () as usize;
        libc::sigaction(libc::SIGUSR2, &action, std::ptr::null_mut());
        libc::raise(libc::SIGUSR1);
        println!("raised: {}", count());
        let mut set = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::sigaddset(&mut set, libc::SIGUSR1);
        libc::sigprocmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        libc::kill(process::id() as i32, libc::SIGUSR1);
        libc::kill(process::id() as i32, libc::SIGUSR1);
        println!("blocked: {}", count());
        libc::sigprocmask(libc::SIG_UNBLOCK, &set, std::ptr::null_mut());
        println!("unblocked: {}", count());
    }
    let status = me(&["exit", "0"]).status()?;
    println!("a child: {status}");

    // A signal ends a call that waits, but `sleep` goes on.
    let (mut reader, _writer) = io::pipe()?;
    let mut child = me(&["send", &libc::SIGUSR2.to_string()]).spawn()?;
    println!("{:?} {}", reader.read(&mut [0; 10]).map_err(|error| error.kind()), count());
    println!("{}", child.wait()?);
    let start = Instant::now();
    let mut child = me(&["send", &libc::SIGUSR2.to_string()]).spawn()?;
    std::thread::sleep(Duration::from_millis(1500));
    println!("slept: {} {}", start.elapsed() >= Duration::from_millis(1500), count());
    println!("{}", child.wait()?);
    Ok(())
}

fn me(arguments: &[&str]) -> Command {
    let mut command = Command::new(ME);
    command.args(arguments);
    command
}

fn describe(what: &str, status: ExitStatus) {
    println!(
        "{what}: {status}, {:?} {:?} {:?} {} {}",
        status.code(),
        status.signal(),
        status.stopped_signal(),
        status.continued(),
        status.core_dumped(),
    );
}

fn print_output(command: &mut Command) -> io::Result<()> {
    let output = command.output()?;
    print!("{}", String::from_utf8_lossy(&output.stdout));
    if !output.status.success() || !output.stderr.is_empty() {
        println!("{} {:?}", output.status, text(&output.stderr));
    }
    Ok(())
}

fn print_error<T: std::fmt::Debug>(what: &str, result: io::Result<T>) {
    match result {
        Ok(value) => println!("{what}: {value:?}"),
        Err(error) => println!("{what}: {error}, {:?} {:?}", error.kind(), error.raw_os_error()),
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// The message of a panic without the number of the thread, and without the advice about
/// backtraces, which wosix does not have.
fn without_numbers(message: &str) -> String {
    let lines = message.lines().filter(|line| !line.starts_with("note: "));
    lines
        .map(|line| match (line.find(" ("), line.find(") ")) {
            (Some(start), Some(end)) if line.starts_with("thread") => {
                format!("{}{}\n", &line[..start], &line[end + 1..])
            }
            _ => format!("{line}\n"),
        })
        .collect()
}

/// Linux can write the memory of a program that ends like this to a file, and says so in the
/// status. wosix does not.
fn without_core_file() {
    let limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: `limit` is there.
    unsafe { libc::setrlimit(libc::RLIMIT_CORE, &limit) };
}

fn groups() {
    // SAFETY: only the first process of a session is not allowed to start a group.
    let (group, started) = unsafe { (libc::getpgid(0) == libc::getpid(), libc::setpgid(0, 0)) };
    println!("own group: {group}, own session: {}", started == -1);
}

fn open_files() -> Vec<i32> {
    // SAFETY: this only asks.
    (0..100).filter(|&number| unsafe { libc::fcntl(number, libc::F_GETFD) } >= 0).collect()
}

/// The same amount to both outputs, in turns.
fn much_output(bytes: usize) {
    let mut left = bytes;
    while left > 0 {
        let part = left.min(10_000);
        io::stdout().write_all(&vec![b'o'; part]).unwrap();
        io::stderr().write_all(&vec![b'e'; part]).unwrap();
        // The order counts when both go to the same file.
        io::stdout().flush().unwrap();
        left -= part;
    }
}

/// Reads everything, then writes it from the end to the start.
fn backwards() -> io::Result<()> {
    let mut data = Vec::new();
    io::stdin().read_to_end(&mut data)?;
    data.reverse();
    io::stdout().write_all(&data)
}

fn handle(signal: i32, handler: extern "C" fn(i32)) {
    // SAFETY: the handlers only do what a handler may do.
    unsafe { libc::signal(signal, handler as *const () as libc::sighandler_t) };
}

extern "C" fn count_signal(_signal: i32) {
    SIGNALS.fetch_add(1, Ordering::Relaxed);
}

extern "C" fn exit_from_handler(signal: i32) {
    // SAFETY: a handler may call this one.
    unsafe { libc::_exit(signal + 10) }
}
