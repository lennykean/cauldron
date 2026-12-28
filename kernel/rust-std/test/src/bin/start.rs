//! What a program finds when it starts: arguments, environment, folder, input, time.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::hash::{BuildHasher, RandomState};
use std::io::{self, BufRead, IsTerminal, Read, Write};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn main() {
    println!("[arguments]");
    for (index, argument) in env::args().enumerate() {
        println!("{index}: {argument:?}");
    }

    println!("[environment]");
    let variables: BTreeMap<String, String> = env::vars().filter(|(name, _)| name != "HOSTNAME").collect();
    for (name, value) in &variables {
        println!("{name}={value}");
    }
    // SAFETY: there is one thread.
    unsafe {
        env::set_var("ADDED", "a value with = and spaces");
        env::remove_var("REMOVED");
    }
    println!("{:?} {:?} {:?}", env::var("ADDED"), env::var("REMOVED"), env::var_os("EMPTY"));
    println!("{:?}", env::split_paths("/a:/b::c").collect::<Vec<_>>());
    println!("{:?} {:?}", env::join_paths(["/a", "/b"]), env::join_paths(["/a:b"]).is_err());

    println!("[folder]");
    println!("{:?}", env::current_dir());
    println!("{:?} {:?}", env::set_current_dir("/tmp"), env::current_dir());
    println!("{:?} {:?}", env::set_current_dir("/none"), env::current_dir());
    println!("{:?} {:?}", env::temp_dir(), env::home_dir());

    println!("[constants]");
    println!("{} {} {}", env::consts::OS, env::consts::FAMILY, env::consts::DLL_SUFFIX);
    println!("{:?}", io::stdin().is_terminal());

    println!("[numbers]");
    println!("{} {} {:e} {:?}", 0.1 + 0.2, f64::MAX, 1234567.891, f32::MIN_POSITIVE);
    println!("{:?} {:?} {:?}", "1e-7".parse::<f64>(), "nan".parse::<f32>(), "x".parse::<i32>());
    println!("{} {}", 2f64.powf(0.5).sin(), (1e10f64).ln().tanh());
    println!("{} {}", u128::MAX / 12_345_678_901_234_567_891, i128::MIN % 1_000_000_007);
    println!("{:>8.3}|{:<8}|{:^8}|{:+}|{:#010x}|{:#?}", 3.14159, "ab", "mid", 5, 255, (1, "x"));

    println!("[hash]");
    let map: HashMap<u32, String> = (0..1000).map(|i| (i, i.to_string())).collect();
    println!("{} {:?} {:?}", map.len(), map.get(&777), map.get(&1000));
    let hashes: HashSet<u64> = (0..100).map(|_| RandomState::new().hash_one("the same text")).collect();
    println!("different hashes: {}", hashes.len());

    println!("[time]");
    let since = SystemTime::now().duration_since(UNIX_EPOCH).unwrap();
    println!("a sensible year: {}", (54..74).contains(&(since.as_secs() / 31_556_952)));
    let start = Instant::now();
    std::thread::sleep(Duration::from_millis(30));
    let slept = start.elapsed();
    println!("slept: {}", slept >= Duration::from_millis(30) && slept < Duration::from_secs(3));
    println!("in order: {}", (0..10_000).map(|_| Instant::now()).is_sorted());
    println!("{:?}", UNIX_EPOCH.checked_sub(Duration::from_secs(1)).map(|early| early < UNIX_EPOCH));

    println!("[memory]");
    let mut large = vec![1u8; 50 << 20];
    large.resize(70 << 20, 2);
    println!("{} {}", large.iter().map(|&byte| u64::from(byte)).sum::<u64>(), large.len());
    drop(large);
    let mut pieces: Vec<Vec<u8>> = Vec::new();
    for size in 1..2000usize {
        pieces.push(vec![size as u8; size * 7]);
        if size % 3 == 0 {
            pieces.swap_remove(size / 3);
        }
    }
    println!("{} {}", pieces.len(), pieces.iter().map(Vec::len).sum::<usize>());
    println!("{:?}", Vec::<u8>::new().try_reserve(usize::MAX / 2).is_err());

    println!("[input]");
    let mut lines = io::stdin().lock().lines();
    println!("{:?}", lines.next().transpose());
    println!("{:?}", lines.next().transpose());
    // It holds a lock that the next lines need.
    drop(lines);
    let mut rest = Vec::new();
    println!("{:?} {:?}", io::stdin().read_to_end(&mut rest), String::from_utf8_lossy(&rest));
    println!("{:?}", io::stdin().read(&mut [0; 10]));

    println!("[output]");
    let mut output = io::stdout().lock();
    for _ in 0..3 {
        output.write_all(&[b'x'; 30]).unwrap();
        output.write_all(b"\n").unwrap();
    }
    write!(output, "without a newline at the end").unwrap();
}
