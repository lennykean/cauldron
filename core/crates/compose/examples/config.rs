//! `docker compose config` for the files of this computer, to compare it with the original.

use futures::executor::block_on;
use futures::future::{FutureExt, LocalBoxFuture};
use std::io::{self, Read};
use wci_compose::Severity;
use wci_compose::config::{Only, Options, show};
use wci_compose::files::{Files, Kind};
use wci_compose::load::{Request, load};

struct Disk;

impl Files for Disk {
    fn read<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>> {
        async move { std::fs::read(path) }.boxed_local()
    }

    fn kind<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, Option<Kind>> {
        async move {
            let kind = std::fs::metadata(path).ok()?;
            Some(if kind.is_dir() {
                Kind::Folder
            } else if kind.is_file() {
                Kind::File
            } else {
                Kind::Other
            })
        }
        .boxed_local()
    }
}

fn main() {
    let folder = std::env::current_dir().expect("there is no current folder");
    let mut request = Request::new(&folder.to_string_lossy());
    request.environment = std::env::vars().collect();
    request.profiles.clear();
    let mut options = Options::default();
    let mut compatible = false;
    let mut quiet = false;
    let mut arguments = std::env::args().skip(1);
    while let Some(argument) = arguments.next() {
        let mut value = || arguments.next().expect("a value is missing");
        match argument.as_str() {
            "-f" | "--file" => request.files.push(value()),
            "-p" | "--project-name" => request.name = Some(value()),
            "--project-directory" => request.directory = Some(value()),
            "--env-file" => request.env_files.push(value()),
            "--profile" => request.profiles.push(value()),
            "--all-resources" => request.all_resources = true,
            "--compatibility" => compatible = true,
            "config" => {}
            "--format" => options.format = Some(value()),
            "-q" | "--quiet" => quiet = true,
            "--no-interpolate" => request.interpolate = false,
            "--no-normalize" => request.normalize = false,
            "--no-path-resolution" => request.resolve_paths = false,
            "--no-consistency" => request.check_consistency = false,
            "--no-env-resolution" => request.resolve_environment = false,
            "--lock-image-digests" => options.lock_images = true,
            "--services" => options.only = Some(Only::Services),
            "--volumes" => options.only = Some(Only::Volumes),
            "--networks" => options.only = Some(Only::Networks),
            "--models" => options.only = Some(Only::Models),
            "--images" => options.only = Some(Only::Images),
            "--profiles" => options.only = Some(Only::Profiles),
            "--environment" => options.only = Some(Only::Environment),
            "--variables" => {
                options.only = Some(Only::Variables);
                request.interpolate = false;
                request.validate = false;
            }
            "--hash" => {
                let names = value();
                let names = names.split(',').filter(|name| *name != "*").map(String::from);
                options.only = Some(Only::Hashes(names.collect()));
            }
            service => request.services.push(service.into()),
        }
    }
    request.compatible = compatible;
    if compatible {
        request.normalize = false;
    }
    if request.files.iter().any(|file| file == "-") {
        let mut text = String::new();
        io::stdin().read_to_string(&mut text).expect("cannot read the input");
        request.contents.insert("-".into(), text);
    }
    let loaded = block_on(load(&request, &Disk));
    for problem in &loaded.problems {
        let is_warning = problem.severity == Severity::Warning;
        eprintln!("{}{}", if is_warning { "Warning: " } else { "" }, problem.text());
    }
    if !loaded.is_good() {
        std::process::exit(1);
    }
    match show(&loaded, &options) {
        Ok(_) if quiet => {}
        Ok(text) => print!("{text}"),
        Err(problems) => {
            eprintln!("{problems}");
            std::process::exit(1);
        }
    }
}
