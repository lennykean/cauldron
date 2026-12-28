//! Small programs for dev environments, in one file. Which one runs depends on the name that it was
//! called by, as with BusyBox. The README in the folder above describes them.

mod ask;
mod calls;
mod frames;
mod init;
mod link;
mod program;
mod sys;

use std::path::Path;
use std::process::exit;

fn main() {
    // What is not Unicode cannot be sent to the editor.
    let mut arguments = std::env::args_os().map(|text| text.to_string_lossy().into_owned());
    let path = arguments.next().unwrap_or_default();
    let mut arguments: Vec<String> = arguments.collect();
    let mut name = Path::new(&path).file_name().unwrap_or_default().to_string_lossy().into_owned();
    // For tests, and for whoever has the file without its links.
    if name.starts_with("cauldron-tools") && !arguments.is_empty() {
        name = arguments.remove(0);
    }
    exit(match name.as_str() {
        "init" => init::run(),
        "calls" => calls::run(),
        "node" => calls::node(),
        "editor-link" => link::run(&arguments),
        "tell-editor" => ask::tell(arguments),
        "" | "cauldron-tools" => {
            eprintln!(
                "Call it by one of its names: init, calls, editor-link, tell-editor, code, askpass, xdg-open"
            );
            2
        }
        command => {
            let has_input = command == "code" && arguments.iter().any(|argument| argument == "-");
            ask::run(command, arguments, ask::Options { has_input, is_quiet: false })
        }
    });
}
