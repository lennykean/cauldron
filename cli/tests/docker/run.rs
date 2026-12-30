//! Runs a command line as a user would, with nothing of the real user around it.

use crate::case::Case;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::{FromRawFd, OwnedFd};
use std::os::unix::fs::symlink;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub struct Outcome {
    pub code: i32,
    /// On a terminal, everything is in here.
    pub out: String,
    pub err: String,
}

/// `tests/wci`, a Docker that also runs Compose projects as wci does.
pub struct Wci {
    pub address: String,
    process: Child,
    /// It builds images with Docker's client, which has to find no passwords.
    _folder: Folder,
}

impl Wci {
    pub fn start(host: &str) -> Wci {
        let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/wci");
        let program = tests.join("target/debug/wci-with-docker");
        assert!(
            program.exists(),
            "build it first: cargo build --manifest-path tests/wci/Cargo.toml"
        );
        let folder = Folder::new(Path::new(crate::JUDGE));
        let line = format!("exec '{}' {host}", program.display());
        let mut process =
            folder.command(&line, host).stdout(Stdio::piped()).spawn().expect("it can start");
        let mut address = String::new();
        BufReader::new(process.stdout.take().unwrap()).read_line(&mut address).unwrap();
        Wci { address: address.trim().into(), process, _folder: folder }
    }
}

impl Drop for Wci {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

/// A place with a home, a working folder, and the program under the name `docker`.
pub struct Folder(PathBuf);

impl Folder {
    pub fn new(program: &Path) -> Folder {
        static COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let count = COUNT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let name = format!("cauldron-cli-{}-{count}", std::process::id());
        let path = std::env::temp_dir().canonicalize().unwrap().join(name);
        for part in ["bin", "home", "work"] {
            std::fs::create_dir_all(path.join(part)).unwrap();
        }
        for name in ["cauldron", "docker"] {
            symlink(program, path.join("bin").join(name)).unwrap();
        }
        // The recordings have archives of bsdtar, which is the only one on macOS.
        let tar = Path::new("/usr/bin/bsdtar");
        if cfg!(target_os = "linux") && tar.exists() {
            symlink(tar, path.join("bin/tar")).unwrap();
        }
        // Docker's client finds its plugins in its configuration. `tools/env.sh` knows the folder.
        if program == Path::new(crate::JUDGE)
            && let Some(tools) = std::env::var_os("CAULDRON_MAIN")
        {
            let plugins = path.join("home/.docker/cli-plugins");
            std::fs::create_dir_all(&plugins).unwrap();
            let ours = Path::new(&tools).join(".cache/tools/docker-cli/cli-plugins");
            for name in ["docker-buildx", "docker-compose"] {
                symlink(ours.join(name), plugins.join(name)).unwrap();
            }
        }
        Folder(path)
    }

    pub fn path(&self) -> &Path {
        &self.0
    }

    /// Where the socket of the engine is, for lines that want one.
    pub fn socket(&self, case: &Case) -> Option<PathBuf> {
        case.socket.then(|| self.0.join("docker.sock"))
    }

    fn command(&self, line: &str, host: &str) -> Command {
        let mut command = Command::new("/bin/sh");
        // No other folder in PATH: Docker's client would find helpers there that keep passwords.
        let path = format!("{}:/usr/bin:/bin", self.0.join("bin").display());
        command.args(["-c", line]).env_clear().env("PATH", path).env("DOCKER_HOST", host);
        command.env("HOME", self.0.join("home")).env("TERM", "xterm").env("LANG", "en_US.UTF-8");
        // A zone that is not that of the engine, and has summer and winter time.
        command.env("TZ", "America/New_York").current_dir(self.0.join("work"));
        // The menu of Docker Compose is for what only Docker Desktop has.
        command.env("COMPOSE_MENU", "false");
        command
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub fn run(case: &Case, folder: &Folder, host: &str, seconds: u64) -> Outcome {
    for (name, content) in &case.files {
        let path = folder.0.join("work").join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }
    let mut command = folder.command(&case.line, host);
    command.envs(case.variables.iter().map(|(name, value)| (name, value)));
    let end = Instant::now() + Duration::from_secs(seconds);
    match case.terminal {
        Some(size) => on_terminal(command, size, case, end),
        None => with_pipes(command, case, end),
    }
}

fn with_pipes(mut command: Command, case: &Case, end: Instant) -> Outcome {
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // A group of its own, to end all of it when it takes too long.
    let mut child = command.process_group(0).spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let input = case.input.clone();
    std::thread::spawn(move || stdin.write_all(input.as_bytes()));
    let out = collect(child.stdout.take().unwrap());
    let err = collect(child.stderr.take().unwrap());
    let code = wait(&mut child, end);
    Outcome { code, out: out.join().unwrap(), err: err.join().unwrap() }
}

fn collect(mut source: impl Read + Send + 'static) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut data = Vec::new();
        let _ = source.read_to_end(&mut data);
        String::from_utf8_lossy(&data).into()
    })
}

fn wait(child: &mut Child, end: Instant) -> i32 {
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return status.code().unwrap_or(-1);
        }
        if Instant::now() > end {
            // SAFETY: this only sends a signal, to the group that was made for the child.
            unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
            let _ = child.wait();
            return -1000;
        }
        std::thread::sleep(Duration::from_millis(3));
    }
}

fn on_terminal(
    mut command: Command,
    (rows, columns): (u16, u16),
    case: &Case,
    end: Instant,
) -> Outcome {
    let (mut ours, theirs) = (0, 0);
    let mut theirs = theirs;
    let mut size = libc::winsize { ws_row: rows, ws_col: columns, ws_xpixel: 0, ws_ypixel: 0 };
    let null = std::ptr::null_mut();
    // SAFETY: the two files are new and belong to nobody else, and `size` lives long enough.
    let (ours, theirs) = unsafe {
        assert_eq!(libc::openpty(&mut ours, &mut theirs, null, null as _, &mut size as _), 0);
        (File::from_raw_fd(ours), OwnedFd::from_raw_fd(theirs))
    };
    let copy = || Stdio::from(theirs.try_clone().unwrap());
    command.stdin(copy()).stdout(copy()).stderr(copy());
    // SAFETY: both calls are allowed between `fork` and `exec`.
    unsafe {
        command.pre_exec(|| {
            libc::setsid();
            libc::ioctl(0, libc::TIOCSCTTY as _, 0);
            Ok(())
        });
    }
    let mut child = command.spawn().unwrap();
    // The end of the output only comes when nobody has their side open any more.
    drop((command, theirs));
    let (mut reader, mut writer) = (ours.try_clone().unwrap(), ours);
    let typing = case.typing.clone();
    let output = std::thread::spawn(move || {
        let mut data = Vec::new();
        let mut typing = typing.into_iter().peekable();
        let mut from = 0;
        let mut space = [0; 65536];
        loop {
            while let Some((after, _)) = typing.peek() {
                let found = String::from_utf8_lossy(&data[from..]).find(after.as_str());
                let Some(at) = found else { break };
                from += at + after.len();
                let (_, text) = typing.next().unwrap();
                let _ = writer.write_all(text.as_bytes());
            }
            match reader.read(&mut space) {
                Ok(0) | Err(_) => break,
                Ok(count) => data.extend_from_slice(&space[..count]),
            }
        }
        String::from_utf8_lossy(&data).into_owned()
    });
    let code = wait(&mut child, end);
    Outcome { code, out: output.join().unwrap(), err: String::new() }
}

/// Removes everything from a Docker except for the images of the tests.
pub fn reset(folder: &Folder, host: &str) {
    const SCRIPT: &str = r#"
        list=$(docker ps -aq); [ -z "$list" ] || docker rm -f -v $list
        docker volume prune -af; docker network prune -f
        docker images --format '{{.Repository}}:{{.Tag}}' | grep -vE '^(alpine:latest|busybox:latest)$' |
            while read -r image; do docker rmi -f "$image"; done
        docker image prune -f
        for name in alpine busybox; do
            docker image inspect $name >/dev/null 2>&1 && continue
            docker pull "$REGISTRY/library/$name" && docker tag "$REGISTRY/library/$name" $name &&
                docker rmi "$REGISTRY/library/$name"
        done"#;
    let judge = Folder::new(Path::new(crate::JUDGE));
    let registry = std::env::var("CAULDRON_REGISTRY").unwrap_or("172.17.0.2:5000".into());
    let mut command = judge.command(SCRIPT, host);
    let output = command.env("REGISTRY", registry).stdin(Stdio::null()).output().unwrap();
    let errors = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "cannot clean {host} up: {errors}");
    let _ = folder;
}
