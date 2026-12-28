//! Looks at images that `machine/src/images.ts` has pulled, and tests containers and volumes on an
//! ordinary computer.

use std::error::Error;
use std::io::{BufWriter, Write, stdout};
use std::path::Path;
use std::thread::spawn;
use std::time::Instant;
use wci_files::file_system::{self, FileSystem, Kind, New, Owner, Position};
use wci_files::volume::{ThreadMemory, VolumeClient, VolumeServer, deliver};
use wci_files::{Options as FsOptions, ROOT};
use wci_images::{Digest, open, open_container, open_volume};
use wci_native_host::{Folder, now};
use wci_testing::{bench, kill};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const HELP: &str = "\
Usage: wci-images <command> <folder> ...

The folder is the one of an image store. An image is known by its ID.

  list <folder> <image> [path]   List a directory
  read <folder> <image> <path>   Print a file
  describe <folder> <image>      Print one line of JSON for every file, with its digest
  measure <folder> <image>       Time every step of opening and reading

For tests of containers and volumes:

  crash-write <folder> <seed>                     Write random operations until killed
  crash-check <before> <found> <seed> <done>      Verify what a kill has left
  bench-files <folder>                            Write and read 10,000 small files
  bench-volume <folder>                           Time single requests to a shared volume

  --image <image>    For crash-*: use a container on top of this image
  --count <n>        For bench-*: how many files or requests";

struct Options {
    command: String,
    args: Vec<String>,
    image: Option<Digest>,
    count: Option<u32>,
}

fn main() {
    let result = read_options().and_then(|options| run(&options));
    if let Err(error) = result {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn read_options() -> Result<Options> {
    let mut words = Vec::new();
    let mut image = None;
    let mut count = None;
    let mut arguments = std::env::args().skip(1);
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--image" => image = Some(read_id(&arguments.next().ok_or(HELP)?)?),
            "--count" => count = Some(arguments.next().ok_or(HELP)?.parse()?),
            option if option.starts_with('-') => return Err(HELP.into()),
            _ => words.push(argument),
        }
    }
    let mut words = words.into_iter();
    Ok(Options { command: words.next().ok_or(HELP)?, args: words.collect(), image, count })
}

/// With or without `sha256:`, because the names of the stores do not have it.
fn read_id(text: &str) -> Result<Digest> {
    let hex = text.strip_prefix("sha256:").unwrap_or(text);
    Ok(format!("sha256:{hex}").parse()?)
}

fn run(options: &Options) -> Result<()> {
    match options.command.as_str() {
        "crash-write" => return crash_write(options),
        "crash-check" => return crash_check(options),
        "bench-files" => return bench_files(options),
        "bench-volume" => return bench_volume(options),
        _ => {}
    }
    let [folder, image, rest @ ..] = options.args.as_slice() else { return Err(HELP.into()) };
    let (storage, image) = (Folder::new(Path::new(folder))?, read_id(image)?);
    let path = rest.first().map_or("/", String::as_str);
    let mut out = BufWriter::new(stdout().lock());
    if options.command == "measure" {
        writeln!(out, "{}", measure(&storage, &image)?)?;
        return Ok(out.flush()?);
    }
    let fs = now(open(&storage, &image))?;
    match options.command.as_str() {
        "list" => list(&fs, path, &mut out)?,
        "read" => {
            let node = wci_testing::find(&fs, path.as_bytes()).map_err(on(path))?;
            let mut result = Ok(());
            wci_testing::read_file(&fs, node, &mut vec![0; 1 << 18], &mut |data| {
                if result.is_ok() {
                    result = out.write_all(data);
                }
            })
            .map_err(on(path))?;
            result?;
        }
        "describe" => {
            let all = wci_testing::describe(&fs).map_err(on("the image"))?;
            out.write_all(all.as_bytes())?;
        }
        _ => return Err(HELP.into()),
    }
    Ok(out.flush()?)
}

/// Adds the path to an error number.
fn on(path: &str) -> impl FnOnce(file_system::Error) -> String {
    move |error| format!("{path}: {error:?}")
}

fn list(fs: &dyn FileSystem, path: &str, out: &mut impl Write) -> Result<()> {
    let directory = wci_testing::find(fs, path.as_bytes()).map_err(on(path))?;
    let mut entries = Vec::new();
    fs.list(directory, b"", &mut |entry| {
        entries.push((String::from_utf8_lossy(entry.name).into_owned(), entry.node, entry.kind));
        true
    })
    .map_err(on(path))?;
    for (name, node, kind) in entries {
        let a = fs.attributes(node).map_err(on(path))?;
        let letter = match kind {
            Kind::File => '-',
            Kind::Directory => 'd',
            Kind::Symlink => 'l',
            Kind::CharDevice => 'c',
            Kind::BlockDevice => 'b',
            Kind::Pipe => 'p',
            Kind::Socket => 's',
        };
        let mut target = vec![0; a.size as usize];
        let arrow = match kind {
            Kind::Symlink => {
                fs.read_link(node, &mut target).map_err(on(path))?;
                format!(" -> {}", String::from_utf8_lossy(&target))
            }
            _ => String::new(),
        };
        writeln!(
            out,
            "{letter}{:04o} {:3} {:5} {:5} {:10} {:11} {name}{arrow}",
            a.permissions,
            a.links,
            a.owner,
            a.group,
            a.size,
            a.modified / 1_000_000_000,
        )?;
    }
    Ok(())
}

/// Returns how many milliseconds each step takes.
fn measure(storage: &Folder, image: &Digest) -> Result<serde_json::Value> {
    let mut times = serde_json::Map::new();
    let mut note = |name: &str, start: Instant, count: f64| {
        times.insert(name.into(), (start.elapsed().as_secs_f64() * 1000.0 / count).into());
    };
    let start = Instant::now();
    let fs = now(open(storage, image))?;
    note("open", start, 1.0);

    let start = Instant::now();
    wci_testing::read_everything(&fs, &mut vec![0; 1 << 17], &mut |_| {}).map_err(on("read"))?;
    note("read everything", start, 1.0);
    for (name, size) in [("read 4 KB", 4096), ("read 64 KB", 65536)] {
        let reads = 20_000;
        let start = Instant::now();
        wci_testing::read_randomly(&fs, reads, size).map_err(on("read"))?;
        note(name, start, reads.into());
    }
    let start = Instant::now();
    let names = wci_testing::look_up_everything(&fs).map_err(on("look up"))?;
    note("look up", start, names as f64);
    Ok(times.into())
}

fn open_for_crash(
    folder: &Path,
    options: &Options,
) -> Result<wci_images::StoredFiles<wci_native_host::FileStore>> {
    let storage = Folder::new(folder)?;
    let fs_options = kill::options(false);
    Ok(match &options.image {
        Some(image) => now(open_container(&storage, "crash", image, fs_options))?,
        None => now(open_volume(&storage, "crash", fs_options))?,
    })
}

fn crash_write(options: &Options) -> Result<()> {
    let [folder, seed] = options.args.as_slice() else {
        return Err(HELP.into());
    };
    let seed: u64 = seed.parse()?;
    let files = open_for_crash(Path::new(folder), options)?;
    let mut out = stdout();
    kill::write(
        &files,
        seed,
        &mut |done| {
            if done <= 20 || done % 10 == 0 {
                let _ = writeln!(out, "{done}");
                let _ = out.flush();
            }
        },
        &mut || false,
    )
    .map_err(|e| -> Box<dyn Error> { e.into() })?;
    Ok(())
}

fn crash_check(options: &Options) -> Result<()> {
    let [before_dir, found_dir, seed, done] = options.args.as_slice() else {
        return Err(HELP.into());
    };
    let seed: u64 = seed.parse()?;
    let done: u64 = done.parse()?;
    let before = open_for_crash(Path::new(before_dir), options)?;
    let found = open_for_crash(Path::new(found_dir), options)?;
    let verified =
        kill::check(&before, &found, seed, done).map_err(|e| -> Box<dyn Error> { e.into() })?;
    println!("{verified}");
    Ok(())
}

fn bench_files(options: &Options) -> Result<()> {
    let folder = Path::new(options.args.first().ok_or(HELP)?);
    let count = options.count.unwrap_or(10_000);
    let _ = std::fs::remove_dir_all(folder);
    let storage = Folder::new(folder)?;
    let fs_options = FsOptions { write_later: true, ..FsOptions::default() };
    let files = now(open_volume(&storage, "bench", fs_options))?;

    let t0 = Instant::now();
    let written_bytes = bench::write_small_files(&files, count).map_err(on("write"))?;
    let create_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let t1 = Instant::now();
    files.sync_all().map_err(on("sync"))?;
    let sync_ms = t1.elapsed().as_secs_f64() * 1000.0;
    let write_total_ms = t0.elapsed().as_secs_f64() * 1000.0;

    let t2 = Instant::now();
    let read_bytes = bench::read_small_files(&files, count).map_err(on("read"))?;
    let read_ms = t2.elapsed().as_secs_f64() * 1000.0;
    files.check().map_err(|d| format!("{d:?}"))?;
    drop(files);

    let t3 = Instant::now();
    let reopened = now(open_volume(&storage, "bench", FsOptions::default()))?;
    let reopen_bytes = bench::read_small_files(&reopened, count).map_err(on("reopen read"))?;
    let reopen_ms = t3.elapsed().as_secs_f64() * 1000.0;
    reopened.check().map_err(|d| format!("{d:?}"))?;
    drop(reopened);

    assert_eq!(written_bytes, read_bytes);
    assert_eq!(written_bytes, reopen_bytes);
    let _ = std::fs::remove_dir_all(folder);

    println!(
        "{}",
        serde_json::json!({
            "files": count,
            "bytes": written_bytes,
            "createMs": create_ms,
            "syncMs": sync_ms,
            "writeTotalMs": write_total_ms,
            "readMs": read_ms,
            "reopenAndReadMs": reopen_ms,
        })
    );
    Ok(())
}

fn bench_volume(options: &Options) -> Result<()> {
    let folder = Path::new(options.args.first().ok_or(HELP)?);
    let count = options.count.unwrap_or(50_000);
    let _ = std::fs::remove_dir_all(folder);
    let storage = Folder::new(folder)?;
    let memory = ThreadMemory::new();
    let events = memory.clone();
    let shared = memory.clone();
    let fs_options = FsOptions {
        write_later: true,
        listener: Some(Box::new(move |event: file_system::Event<'_>| deliver(&events, &event))),
        ..FsOptions::default()
    };
    let files = now(open_volume(&storage, "vol", fs_options))?;
    let server = spawn(move || {
        let server = VolumeServer::new(files, shared);
        server.run().expect("volume server");
        server.files().check().expect("volume check")
    });

    let client = VolumeClient::connect(memory.clone()).map_err(on("connect"))?;
    // Warm up
    bench::bench_attributes(&client, 1_000).map_err(on("warmup"))?;

    let t0 = Instant::now();
    bench::bench_attributes(&client, count).map_err(on("bench attributes"))?;
    let attr_us = t0.elapsed().as_secs_f64() * 1e6 / count as f64;

    let owner = Owner { permissions: 0o644, owner: 0, group: 0 };
    let node = client.create(ROOT, b"data", New::File, owner, 1).map_err(on("create"))?;
    let buf = vec![0xab; 4096];
    client.write(node, Position::At(0), &mut buf.as_slice(), 1).map_err(on("write"))?;
    bench::bench_read(&client, node, 1_000, 4096).map_err(on("warmup read"))?;

    let t1 = Instant::now();
    bench::bench_read(&client, node, count, 4096).map_err(on("bench read"))?;
    let read_us = t1.elapsed().as_secs_f64() * 1e6 / count as f64;

    client.release(node);
    client.disconnect(client.number()).map_err(on("disconnect"))?;
    client.stop_worker().map_err(on("stop"))?;
    server.join().expect("server thread");
    let _ = std::fs::remove_dir_all(folder);

    println!(
        "{}",
        serde_json::json!({
            "requests": count,
            "attributesUs": attr_us,
            "read4kUs": read_us,
        })
    );
    Ok(())
}
