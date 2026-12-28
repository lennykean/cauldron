//! Does what its first argument says. test/runner.test.ts starts it with run.mjs, and as an ordinary
//! program of this PC: both have to do the same.
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpStream};
use std::os::unix::fs::{PermissionsExt, symlink};
use std::os::unix::net::UnixStream;
use std::time::Duration;
use std::{env, fs, thread};

fn main() -> io::Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    match args[0].as_str() {
        "show" => show(&args[1..]),
        "files" => files(),
        "talk" => talk(),
        "wait" => {
            println!("it waits");
            thread::sleep(Duration::from_secs(600));
            Ok(())
        }
        "repeat" => loop {
            println!("again");
        },
        other => panic!("what is {other}?"),
    }
}

fn show(args: &[String]) -> io::Result<()> {
    println!("{args:?}");
    println!("{:?} {:?}", env::var("NAME"), env::var("TZ"));
    println!("{:?}", io::read_to_string(io::stdin())?);
    eprintln!("an error");
    std::process::exit(7);
}

fn files() -> io::Result<()> {
    println!("{}", env::current_dir()?.display());
    println!("{:?}", fs::read_to_string("changed.txt")?);
    fs::write("changed.txt", "after")?;
    fs::set_permissions("same.txt", fs::Permissions::from_mode(0o600))?;
    fs::create_dir_all("new/deep")?;
    fs::write("new/deep/script", "#!/bin/sh\n")?;
    fs::set_permissions("new/deep/script", fs::Permissions::from_mode(0o755))?;
    fs::hard_link("new/deep/script", "new/same")?;
    symlink("deep/script", "new/link")
}

/// With a server at a Unix socket in the folder, and with one at a port.
fn talk() -> io::Result<()> {
    let mut near = UnixStream::connect("socket")?;
    near.write_all(b"near")?;
    near.shutdown(Shutdown::Write)?;
    println!("{}", io::read_to_string(&mut near)?);
    let mut far = TcpStream::connect(env::var("SERVER").unwrap())?;
    far.write_all(b"far")?;
    far.shutdown(Shutdown::Write)?;
    let mut answer = String::new();
    far.read_to_string(&mut answer)?;
    println!("{answer}");
    Ok(())
}
