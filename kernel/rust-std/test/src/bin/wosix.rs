//! What is different from Linux on purpose, and the terminal. run.ts knows what this has to
//! print, and it types and changes the size of the terminal when this asks for it.

use std::env;
use std::io::{self, IsTerminal, Read};
use std::os::unix::process::CommandExt;
use std::process::{Command, Output};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

fn main() -> io::Result<()> {
    match env::args().nth(1).as_deref() {
        None => {}
        Some("recursion") => {
            println!("{}", recursion(1));
            return Ok(());
        }
        Some(_) => {
            let lock = Mutex::new(1);
            let _first = lock.lock().unwrap();
            println!("{:?} {:?}", lock.try_lock().is_err(), lock.lock());
            return Ok(());
        }
    }
    println!("processor: {}, process {}", env::consts::ARCH, rust_std_test::number());
    let me = env::current_exe()?;
    println!("this program: {}", me.display());
    println!("processors: {:?}", thread::available_parallelism());
    println!("a thread: {}", thread::Builder::new().spawn(|| ()).unwrap_err());
    println!("another user: {}", Command::new(&me).uid(1).spawn().unwrap_err());
    let mut command = Command::new(&me);
    // SAFETY: nobody calls this function.
    unsafe { command.pre_exec(|| Ok(())) };
    println!("pre_exec: {}", command.spawn().unwrap_err());
    for role in ["recursion", "locked twice"] {
        let Output { status, stderr, .. } = Command::new(&me).arg(role).output()?;
        // The first two lines of a panic are empty, and the place in the source.
        println!("{role}: {status}, {:?}", String::from_utf8_lossy(&stderr).lines().nth(2));
    }
    terminal()
}

#[expect(unconditional_recursion)]
fn recursion(depth: u64) -> u64 {
    std::hint::black_box([depth; 100])[50] + recursion(depth + 1)
}

static RESIZED: AtomicBool = AtomicBool::new(false);

extern "C" fn note_size(_signal: i32) {
    RESIZED.store(true, Ordering::Relaxed);
}

fn terminal() -> io::Result<()> {
    println!("terminal: {} {:?}", io::stdin().is_terminal(), size());
    // SAFETY: the structures are there, and the handler only stores a value.
    unsafe {
        let mut before: libc::termios = std::mem::zeroed();
        assert_eq!(libc::tcgetattr(0, &mut before), 0);
        let mut raw = before;
        libc::cfmakeraw(&mut raw);
        assert_eq!(libc::tcsetattr(0, libc::TCSANOW, &raw), 0);
        print!("press a key\r\n");
        let mut key = [0];
        io::stdin().read_exact(&mut key)?;
        assert_eq!(libc::tcsetattr(0, libc::TCSANOW, &before), 0);
        println!("key: {key:?}");

        let mut set = std::mem::zeroed();
        let mut old = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::sigaddset(&mut set, libc::SIGWINCH);
        libc::sigprocmask(libc::SIG_BLOCK, &set, &mut old);
        libc::signal(libc::SIGWINCH, note_size as *const () as libc::sighandler_t);
        println!("change the size");
        while !RESIZED.load(Ordering::Relaxed) {
            libc::sigsuspend(&old);
        }
    }
    println!("now: {:?}", size());
    Ok(())
}

/// Rows and columns.
fn size() -> (u16, u16) {
    // SAFETY: the call fills in the structure.
    let mut size: libc::winsize = unsafe { std::mem::zeroed() };
    assert_eq!(unsafe { libc::ioctl(0, libc::TIOCGWINSZ, &mut size) }, 0);
    (size.ws_row, size.ws_col)
}
