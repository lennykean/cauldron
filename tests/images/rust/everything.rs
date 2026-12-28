//! Threads, channels, files, sockets and panics.
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, RwLock};
use std::{fs, panic, thread, time::Duration};

fn main() -> std::io::Result<()> {
    let total = Arc::new(Mutex::new(0u64));
    let threads: Vec<_> = (0..8)
        .map(|i| {
            let total = total.clone();
            thread::spawn(move || (0..1000).for_each(|n| *total.lock().unwrap() += n * i))
        })
        .collect();
    threads.into_iter().for_each(|thread| thread.join().unwrap());
    println!("{}", total.lock().unwrap());

    let (sender, receiver) = mpsc::sync_channel(2);
    for id in 0..3 {
        let sender = sender.clone();
        thread::spawn(move || (0..5).for_each(|n| sender.send(id * 10 + n).unwrap()));
    }
    drop(sender);
    let mut received: Vec<i32> = receiver.iter().collect();
    received.sort();
    println!("{received:?}");
    println!("{:?}", mpsc::channel::<()>().1.recv_timeout(Duration::from_millis(20)).is_err());

    let mut counts = BTreeMap::new();
    let shared = RwLock::new(AtomicUsize::new(0));
    thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| shared.read().unwrap().fetch_add(1, Ordering::Relaxed));
        }
    });
    for word in "the cat and the dog".split(' ') {
        *counts.entry(word).or_insert(0) += 1;
    }
    println!("{counts:?} {}", shared.read().unwrap().load(Ordering::Relaxed));

    panic::set_hook(Box::new(|info| eprintln!("panic: {info}")));
    let numbers = vec![1, 2, 3];
    let index = std::env::args().count() + 5;
    println!("{}", panic::catch_unwind(|| numbers[index]).is_err());
    println!("{:?} {:?}", "12x".parse::<i32>(), u8::try_from(300));

    fs::write("/file", "one\ntwo\n")?;
    let lines: Vec<String> = BufReader::new(fs::File::open("/file")?).lines().collect::<Result<_, _>>()?;
    println!("{lines:?} {} {:?}", fs::metadata("/file")?.len(), fs::read("/missing").map_err(|error| error.kind()));

    let listener = TcpListener::bind("127.0.0.1:0")?;
    let address = listener.local_addr()?;
    let server = thread::spawn(move || -> std::io::Result<()> {
        let (mut connection, _) = listener.accept()?;
        let mut text = String::new();
        connection.read_to_string(&mut text)?;
        connection.write_all(text.to_uppercase().as_bytes())
    });
    let mut client = TcpStream::connect(address)?;
    client.write_all(b"over tcp")?;
    client.shutdown(std::net::Shutdown::Write)?;
    let mut answer = String::new();
    client.read_to_string(&mut answer)?;
    server.join().unwrap()?;
    println!("{answer}");
    std::process::exit(4);
}
