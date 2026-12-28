//! Reads YAML and writes it again, to compare that with other programs.

use std::io::Read;
use wci_compose::{json, out::Out, yaml};

fn main() {
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text).expect("cannot read the input");
    let as_json = std::env::args().any(|argument| argument == "--json");
    match yaml::read(&text, 0) {
        Ok(documents) => {
            for document in documents {
                let out = Out::from(&document.node.value);
                if as_json {
                    println!("{}", json::pretty(&out));
                } else {
                    print!("{}", yaml::write(&out));
                }
            }
        }
        Err(problems) => {
            for problem in problems.0 {
                eprintln!("{:?}: {}", problem.span, problem.message);
            }
            std::process::exit(1);
        }
    }
}
