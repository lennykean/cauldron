//! Joins the editor with a container. The editor starts it there with `docker exec`, and everything
//! goes through its input and output, in frames: connections from commands such as `code`, programs
//! that the editor runs, and connections to what listens in the container. It knows nothing about
//! the contents.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::os::fd::{AsRawFd, OwnedFd, RawFd};
use std::os::unix::fs::{FileTypeExt, MetadataExt, symlink};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ExitStatus};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::frames::{Frame, Input, Kind, Output, PIECE};
use crate::program::{self, Outcome, Run};
use crate::sys::{self, Ready, Watch};

const INPUT: RawFd = 0;
const OUTPUT: RawFd = 1;

/// How many files are watched besides those of the channels.
const ALWAYS: usize = 4;

/// How much each side may send in one channel before the other says that it has taken some of it. So
/// what nobody reads does not stop the others, and does not fill the memory.
const WINDOW: usize = 1 << 20;

/// Nothing more is read while this much waits for the editor.
const FULL: usize = 4 * PIECE;

/// Something that a program has started can keep its output open for ever. After the program has
/// ended, this is how long the next piece may take.
const LAST_WORDS: Duration = Duration::from_millis(500);

/// Containers cannot make anybody wait for longer with a port that does not answer.
const CONNECTING: Duration = Duration::from_secs(1);

/// What the editor wants to begin.
#[derive(Deserialize)]
#[serde(untagged)]
enum Order {
    Run(Run),
    /// To 127.0.0.1, or ::1 if nobody listens there.
    Port {
        port: u16,
    },
    Socket {
        socket: PathBuf,
    },
    /// On this port of 127.0.0.1, or on any with 0. Each connection becomes a channel.
    Listen {
        listen: u16,
    },
}

enum Far {
    /// Both kinds of sockets: the calls are the same.
    Connection(UnixStream),
    Program(Program),
    Listener(TcpListener),
}

struct Program {
    child: Child,
    input: Option<ChildStdin>,
    /// Standard output and standard error, until they end.
    outputs: Vec<(Kind, OwnedFd)>,
    status: Option<ExitStatus>,
    /// When something came from it for the last time.
    heard: Instant,
}

struct Channel {
    far: Far,
    /// What the editor has sent, and nobody has taken yet.
    waiting: Vec<u8>,
    /// How much was taken since the editor heard about it.
    taken: usize,
    /// How much the editor still takes.
    room: usize,
    /// The editor sends no more.
    is_told_all: bool,
    /// The other side sends no more.
    has_heard_all: bool,
}

/// What `poll` watches, after the files that are always there.
struct Watched {
    number: u32,
    part: Part,
}

#[derive(Clone, Copy, PartialEq)]
enum Part {
    Connection,
    ProgramInput,
    ProgramOutput(Kind),
    Listener,
}

struct Link {
    /// For commands.
    listener: Option<UnixListener>,
    path: PathBuf,
    inode: u64,
    input: Input,
    output: Output,
    channels: BTreeMap<u32, Channel>,
    /// The number of the next channel that begins here. The editor has the odd ones.
    next: u32,
    bell: UnixStream,
    _ringer: UnixStream,
}

/// `editor-link SOCKET [RUNTIME_SOCKET]`. An alias in a terminal may be on the
/// persistent disk. Leave it in place while the private listener is parked.
pub fn run(arguments: &[String]) -> i32 {
    let (socket, alias) = match arguments {
        [socket] => (Path::new(socket), None),
        [alias, socket] => (Path::new(socket), Some(Path::new(alias))),
        _ => {
            eprintln!("Usage: editor-link SOCKET [RUNTIME_SOCKET]");
            return 2;
        }
    };
    let result = Link::open(socket, alias).and_then(|mut link| {
        let result = link.serve();
        link.end();
        if link.listener.is_some() {
            let _ = link.unlink();
            if let Some(alias) = alias
                && fs::read_link(alias).is_ok_and(|target| target == socket)
            {
                let _ = fs::remove_file(alias);
            }
        }
        result
    });
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("editor-link: {error}");
            1
        }
    }
}

fn publish(path: &Path, socket: &Path) -> io::Result<()> {
    if fs::read_link(path).is_ok_and(|target| target == socket) {
        return Ok(());
    }
    if let Ok(entry) = fs::symlink_metadata(path) {
        let stale = (entry.is_symlink() || entry.file_type().is_socket())
            && UnixStream::connect(path).is_err_and(|error| {
                matches!(error.kind(), io::ErrorKind::ConnectionRefused | io::ErrorKind::NotFound)
            });
        if !stale || fs::symlink_metadata(path)?.ino() != entry.ino() {
            return Err(io::Error::from_raw_os_error(libc::EADDRINUSE));
        }
        fs::remove_file(path)?;
    }
    symlink(socket, path).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists {
            io::Error::from_raw_os_error(libc::EADDRINUSE)
        } else {
            error
        }
    })
}

/// A file that is left from before does not count: nobody answers there.
fn listen_at(path: &Path) -> io::Result<UnixListener> {
    let bind = || sys::privately(|| UnixListener::bind(path));
    match bind() {
        Err(error)
            if error.kind() == io::ErrorKind::AddrInUse && UnixStream::connect(path).is_err() =>
        {
            fs::remove_file(path)?;
            bind()
        }
        result => result,
    }
}

fn listen(port: u16) -> io::Result<(TcpListener, u16)> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port))?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    Ok((listener, port))
}

fn connect(port: u16) -> io::Result<UnixStream> {
    let connect = |address| TcpStream::connect_timeout(&SocketAddr::new(address, port), CONNECTING);
    // Some programs listen on `localhost`, and only on its first address.
    let stream = connect(Ipv4Addr::LOCALHOST.into())
        .or_else(|error| connect(Ipv6Addr::LOCALHOST.into()).map_err(|_| error))?;
    stream.set_nodelay(true)?;
    Ok(UnixStream::from(OwnedFd::from(stream)))
}

impl Link {
    fn open(path: &Path, alias: Option<&Path>) -> Result<Link, String> {
        let because = |error: io::Error| format!("{}: {error}", path.display());
        let (bell, ringer) = UnixStream::pair().map_err(because)?;
        for socket in [&bell, &ringer] {
            socket.set_nonblocking(true).map_err(because)?;
        }
        sys::ring(ringer.as_raw_fd());
        sys::note(libc::SIGCHLD);
        for file in [INPUT, OUTPUT] {
            sys::do_not_block(file).map_err(because)?;
        }
        let listener = if let Some(alias) = alias {
            let listener = sys::privately(|| UnixListener::bind(path)).map_err(because)?;
            if let Err(error) = publish(alias, path) {
                let _ = fs::remove_file(path);
                return Err(format!("{}: {error}", alias.display()));
            }
            listener
        } else {
            listen_at(path).map_err(because)?
        };
        listener.set_nonblocking(true).map_err(because)?;
        Ok(Link {
            listener: Some(listener),
            path: path.into(),
            inode: fs::symlink_metadata(path).map_err(because)?.ino(),
            input: Input::default(),
            output: Output::default(),
            channels: BTreeMap::new(),
            next: 2,
            bell,
            _ringer: ringer,
        })
    }

    /// Goes on until the editor closes the input.
    fn serve(&mut self) -> Result<(), String> {
        self.output.json(Kind::Open, 0, &json!({ "version": 1, "pid": std::process::id() }));
        let mut buffer = vec![0; PIECE];
        loop {
            let (watches, watched) = self.watches();
            let ready = sys::wait(&watches, self.limit());
            let [input, output, bell, socket] = ready[..ALWAYS] else { unreachable!() };
            if input.read && !self.read_orders(&mut buffer)? {
                return Ok(());
            }
            if bell.read {
                while matches!(self.bell.read(&mut buffer), Ok(1..)) {}
                self.collect();
            }
            if socket.read {
                let _ = self.accept_command();
            }
            for (Watched { number, part }, ready) in watched.iter().zip(&ready[ALWAYS..]) {
                self.go_on(*number, *part, *ready, &mut buffer);
            }
            self.finish_programs();
            if output.write && self.output.write(OUTPUT).is_err() {
                return Ok(());
            }
        }
    }

    /// The first ones are always the same.
    fn watches(&self) -> (Vec<Watch>, Vec<Watched>) {
        let read = |file| Watch { file, read: true, write: false };
        let is_due = self.output.patience() == Some(Duration::ZERO);
        let mut watches = vec![
            read(INPUT),
            // Poll skips negative numbers.
            Watch { file: if is_due { OUTPUT } else { -1 }, read: false, write: is_due },
            read(self.bell.as_raw_fd()),
            read(self.listener.as_ref().map_or(-1, AsRawFd::as_raw_fd)),
        ];
        debug_assert_eq!(watches.len(), ALWAYS);
        let mut watched = Vec::new();
        for (&number, channel) in &self.channels {
            let may_read = self.may_read(channel);
            let mut add = |part, file, read, write| {
                watches.push(Watch { file, read, write });
                watched.push(Watched { number, part });
            };
            match &channel.far {
                Far::Connection(socket) => {
                    let read = may_read && !channel.has_heard_all;
                    let write = !channel.waiting.is_empty();
                    // After its end, `poll` still tells when nobody is there any more. Before, that
                    // would come again and again while there is no room.
                    if read || write || channel.has_heard_all {
                        add(Part::Connection, socket.as_raw_fd(), read, write);
                    }
                }
                Far::Program(program) => {
                    if let Some(input) = &program.input
                        && !channel.waiting.is_empty()
                    {
                        add(Part::ProgramInput, input.as_raw_fd(), false, true);
                    }
                    if may_read {
                        for (kind, file) in &program.outputs {
                            add(Part::ProgramOutput(*kind), file.as_raw_fd(), true, false);
                        }
                    }
                }
                Far::Listener(listener) => add(Part::Listener, listener.as_raw_fd(), true, false),
            }
        }
        (watches, watched)
    }

    /// Whether the editor takes more from this channel.
    fn may_read(&self, channel: &Channel) -> bool {
        channel.room > 0 && self.output.len() < FULL
    }

    /// How long it may wait if nothing happens.
    fn limit(&self) -> Option<Duration> {
        let patience = self.output.patience().filter(|time| !time.is_zero());
        let last_words = self.channels.values().filter_map(|channel| match &channel.far {
            Far::Program(program) if program.status.is_some() && self.may_read(channel) => {
                Some(LAST_WORDS.saturating_sub(program.heard.elapsed()))
            }
            _ => None,
        });
        patience.into_iter().chain(last_words).min()
    }

    // --- What the editor wants --------------------------------------------------------------

    /// Says whether more can come.
    fn read_orders(&mut self, buffer: &mut [u8]) -> Result<bool, String> {
        match sys::read(INPUT, buffer) {
            Ok(0) => return Ok(false),
            Ok(count) => self.input.add(&buffer[..count]),
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
            Err(_) => return Ok(false),
        }
        while let Some(frame) = self.input.next()? {
            if frame.number == 0
                && frame.kind == Kind::Open
                && serde_json::from_slice::<serde_json::Value>(&frame.data)
                    .is_ok_and(|order| order == json!({ "closeIfIdle": true }))
            {
                let answer = match self.close_if_idle() {
                    Ok(true) => {
                        self.output.json(Kind::Close, 0, &json!({ "exit": 0 }));
                        self.output.write(OUTPUT).map_err(|error| error.to_string())?;
                        return Ok(false);
                    }
                    Ok(false) => json!({ "error": "EBUSY" }),
                    Err(error) => json!({ "error": error.to_string() }),
                };
                self.output.json(Kind::Close, 0, &answer);
                continue;
            }
            self.follow(frame);
        }
        Ok(true)
    }

    fn follow(&mut self, Frame { kind, number, data }: Frame) {
        if kind == Kind::Open {
            return self.begin(number, &data);
        }
        // What has ended meanwhile gets no more frames.
        let Some(channel) = self.channels.get_mut(&number) else { return };
        match kind {
            Kind::Data if !channel.is_told_all => {
                channel.waiting.extend_from_slice(&data);
                self.pass_on(number);
            }
            Kind::End => {
                channel.is_told_all = true;
                self.pass_on(number);
            }
            Kind::More => {
                let count = data.try_into().map_or(0, u32::from_be_bytes);
                channel.room += count as usize;
            }
            Kind::Close => match &channel.far {
                Far::Connection(_) | Far::Listener(_) => self.close(number, &Outcome::default()),
                Far::Program(program) => {
                    let order: serde_json::Value =
                        serde_json::from_slice(&data).unwrap_or_default();
                    let signal = order["signal"].as_str().and_then(program::signal_number);
                    // After it has ended, its number could belong to somebody else.
                    if program.status.is_none() {
                        sys::signal_group(program.child.id(), signal.unwrap_or(libc::SIGTERM));
                    }
                }
            },
            _ => {}
        }
    }

    fn begin(&mut self, number: u32, order: &[u8]) {
        let far = match serde_json::from_slice(order) {
            Ok(Order::Run(run)) => program::start(&run).map(Program::new).map(Far::Program),
            Ok(Order::Port { port }) => {
                connect(port).and_then(ready_to_use).map_err(|error| Outcome::failed(&error, None))
            }
            Ok(Order::Socket { socket }) => UnixStream::connect(&socket)
                .and_then(ready_to_use)
                .map_err(|error| Outcome::failed(&error, Some(socket))),
            Ok(Order::Listen { listen: port }) => listen(port)
                .map(|(listener, port)| {
                    self.output.json(Kind::Open, number, &json!({ "port": port }));
                    Far::Listener(listener)
                })
                .map_err(|error| Outcome::failed(&error, None)),
            Err(error) => Err(Outcome { error: Some(error.to_string()), ..Default::default() }),
        };
        match far {
            Ok(far) => drop(self.channels.insert(number, Channel::new(far))),
            Err(result) => self.close(number, &result),
        }
    }

    // --- What happens in the container --------------------------------------------------------

    fn unlink(&self) -> io::Result<()> {
        if fs::symlink_metadata(&self.path)?.ino() != self.inode {
            return Err(io::Error::from_raw_os_error(libc::EADDRINUSE));
        }
        fs::remove_file(&self.path)
    }

    /// A command may have connected without the editor hearing about it yet.
    fn close_if_idle(&mut self) -> io::Result<bool> {
        if !self.input.is_empty() || self.output.len() != 0 || !self.channels.is_empty() {
            return Ok(false);
        }
        self.accept_command()?;
        if !self.channels.is_empty() {
            return Ok(false);
        }
        // Unix shutdown stops new admissions atomically but leaves the queue for accept.
        // On macOS the native test helper can only withdraw the name.
        #[cfg(not(target_vendor = "apple"))]
        let stop = self.listener.as_ref().map(|socket| socket.try_clone()).transpose()?;
        self.unlink()?;
        #[cfg(not(target_vendor = "apple"))]
        if let Some(listener) = stop {
            UnixStream::from(OwnedFd::from(listener)).shutdown(Shutdown::Read)?;
        }
        self.accept_command()?;
        self.listener = None;
        if self.channels.is_empty() {
            return Ok(true);
        }
        // The connection won the race. Keep serving it and restore the listener without
        // taking a path another process has claimed in the meantime.
        let listener = sys::privately(|| UnixListener::bind(&self.path))?;
        listener.set_nonblocking(true)?;
        self.inode = fs::symlink_metadata(&self.path)?.ino();
        self.listener = Some(listener);
        Ok(false)
    }

    fn accept_command(&mut self) -> io::Result<()> {
        while let Some(listener) = &self.listener {
            match listener.accept() {
                Ok((socket, _)) => self.welcome(socket, &json!({ "from": "socket" })),
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    fn accept_connection(&mut self, listener: u32) {
        while let Some(Channel { far: Far::Listener(it), .. }) = self.channels.get(&listener)
            && let Ok((socket, _)) = it.accept()
        {
            let _ = socket.set_nodelay(true);
            let socket = UnixStream::from(OwnedFd::from(socket));
            self.welcome(socket, &json!({ "from": "port", "listener": listener }));
        }
    }

    fn welcome(&mut self, socket: UnixStream, reason: &serde_json::Value) {
        let Ok(far) = ready_to_use(socket) else { return };
        let number = self.next;
        self.next += 2;
        self.channels.insert(number, Channel::new(far));
        self.output.json(Kind::Open, number, reason);
    }

    fn go_on(&mut self, number: u32, part: Part, ready: Ready, buffer: &mut [u8]) {
        if ready.write {
            self.pass_on(number);
        }
        // It can have ended since `poll` looked.
        let Some(channel) = self.channels.get_mut(&number) else { return };
        let space = channel.room.min(buffer.len());
        match part {
            // The other output of the same program can have taken the last of the room.
            Part::ProgramOutput(kind) if ready.read && space > 0 => {
                let Far::Program(program) = &mut channel.far else { return };
                let Some(at) = program.outputs.iter().position(|(other, _)| *other == kind) else {
                    return;
                };
                match sys::read(program.outputs[at].1.as_raw_fd(), &mut buffer[..space]) {
                    Ok(count @ 1..) => {
                        program.heard = Instant::now();
                        channel.room -= count;
                        self.output.data(kind, number, &buffer[..count]);
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                    _ => drop(program.outputs.remove(at)),
                }
            }
            Part::Connection if ready.read && space > 0 && !channel.has_heard_all => {
                let Far::Connection(socket) = &mut channel.far else { return };
                match socket.read(&mut buffer[..space]) {
                    Ok(0) if ready.gone => self.close(number, &Outcome::default()),
                    Ok(0) => {
                        channel.has_heard_all = true;
                        self.output.data(Kind::End, number, &[]);
                        self.output.hurry();
                        self.close_if_over(number);
                    }
                    Ok(count) => {
                        channel.room -= count;
                        self.output.data(Kind::Data, number, &buffer[..count]);
                        self.output.hurry();
                    }
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                    Err(error) => self.close(number, &Outcome::failed(&error, None)),
                }
            }
            Part::Connection if ready.gone => self.close(number, &Outcome::default()),
            Part::Listener if ready.read => self.accept_connection(number),
            _ => {}
        }
    }

    /// Gives the program or the connection what waits for it.
    fn pass_on(&mut self, number: u32) {
        let Some(channel) = self.channels.get_mut(&number) else { return };
        let mut done = 0;
        let mut problem = None;
        while done < channel.waiting.len() {
            let rest = &channel.waiting[done..];
            let result = match &mut channel.far {
                Far::Connection(socket) => socket.write(rest),
                Far::Program(Program { input: Some(input), .. }) => {
                    sys::write(input.as_raw_fd(), rest)
                }
                // It has closed its input, and does not want the rest.
                Far::Program(_) | Far::Listener(_) => Ok(rest.len()),
            };
            match result {
                Ok(count) => done += count,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) => match &mut channel.far {
                    Far::Program(program) => program.input = None,
                    _ => {
                        problem = Some(error);
                        break;
                    }
                },
            }
        }
        channel.waiting.drain(..done);
        channel.taken += done;
        if channel.taken >= WINDOW / 2 {
            let count = std::mem::take(&mut channel.taken) as u32;
            self.output.data(Kind::More, number, &count.to_be_bytes());
            self.output.hurry();
        }
        if let Some(error) = problem {
            return self.close(number, &Outcome::failed(&error, None));
        }
        if channel.is_told_all && channel.waiting.is_empty() {
            match &mut channel.far {
                Far::Program(program) => program.input = None,
                Far::Connection(socket) => drop(socket.shutdown(Shutdown::Write)),
                Far::Listener(_) => {}
            }
            self.close_if_over(number);
        }
    }

    fn close_if_over(&mut self, number: u32) {
        let is_over = self.channels.get(&number).is_some_and(|channel| {
            matches!(channel.far, Far::Connection(_))
                && channel.has_heard_all
                && channel.is_told_all
                && channel.waiting.is_empty()
        });
        if is_over {
            self.close(number, &Outcome::default());
        }
    }

    /// The last frame of every channel.
    fn close(&mut self, number: u32, result: &impl Serialize) {
        self.channels.remove(&number);
        self.output.json(Kind::Close, number, result);
    }

    /// Asks all programs whether they have ended.
    fn collect(&mut self) {
        for channel in self.channels.values_mut() {
            if let Far::Program(program) = &mut channel.far
                && program.status.is_none()
                && let Ok(Some(status)) = program.child.try_wait()
            {
                program.status = Some(status);
                program.heard = Instant::now();
            }
        }
    }

    fn finish_programs(&mut self) {
        let over: Vec<(u32, ExitStatus)> = self
            .channels
            .iter()
            .filter_map(|(number, channel)| match &channel.far {
                Far::Program(Program { status: Some(status), outputs, heard, .. })
                    if outputs.is_empty()
                        || (self.may_read(channel) && heard.elapsed() >= LAST_WORDS) =>
                {
                    Some((*number, *status))
                }
                _ => None,
            })
            .collect();
        for (number, status) in over {
            self.close(number, &Outcome::ended(status));
        }
    }

    /// Nobody is there any more who could want something from these programs.
    fn end(&mut self) {
        for channel in self.channels.values() {
            if let Far::Program(Program { child, status: None, .. }) = &channel.far {
                sys::signal_group(child.id(), libc::SIGTERM);
            }
        }
    }
}

fn ready_to_use(socket: UnixStream) -> io::Result<Far> {
    socket.set_nonblocking(true)?;
    Ok(Far::Connection(socket))
}

impl Channel {
    fn new(far: Far) -> Channel {
        Channel {
            far,
            waiting: Vec::new(),
            taken: 0,
            room: WINDOW,
            is_told_all: false,
            has_heard_all: false,
        }
    }
}

impl Program {
    fn new(mut child: Child) -> Program {
        let outputs = [
            child.stdout.take().map(|file| (Kind::Data, OwnedFd::from(file))),
            child.stderr.take().map(|file| (Kind::Errors, OwnedFd::from(file))),
        ];
        let input = child.stdin.take();
        let outputs: Vec<(Kind, OwnedFd)> = outputs.into_iter().flatten().collect();
        let files = outputs.iter().map(|(_, file)| file.as_raw_fd());
        for file in files.chain(input.as_ref().map(|input| input.as_raw_fd())) {
            // They are open, so this cannot fail.
            let _ = sys::do_not_block(file);
        }
        Program { child, input, outputs, status: None, heard: Instant::now() }
    }
}
