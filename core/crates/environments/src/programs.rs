//! Runs programs in containers to their end, and reads what they say.

use futures::stream::StreamExt;
use wci_api::exec::ExecOptions;
use wci_api::output::Stream;
use wci_compose::docker::{Client, Result, failure};

/// A line of output.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Line<'a> {
    pub text: &'a str,
    pub is_error: bool,
    /// The program goes back to the start of this line and writes another one over it. Programs draw
    /// how far they are like this.
    pub is_temporary: bool,
}

/// Runs a program. `show` gets each line of its output. Returns its exit code.
pub async fn run(
    docker: &Client,
    container: &str,
    options: ExecOptions,
    mut show: impl FnMut(Line),
) -> Result<i64> {
    let name = options.cmd.iter().flatten().next().cloned().unwrap_or_default();
    let options = ExecOptions { attach_stdout: true, attach_stderr: true, ..options };
    let exec = docker.create_exec(container, &options).await?;
    let mut output = docker.start_exec(&exec, false).await?;
    let mut rests: [Lines; 2] = Default::default();
    while let Some(piece) = output.next().await {
        let (stream, data) = piece?;
        let is_error = stream == Stream::Stderr;
        rests[usize::from(is_error)].add(&data, |text, is_temporary| {
            show(Line { text, is_error, is_temporary });
        });
    }
    for (index, rest) in rests.into_iter().enumerate() {
        rest.end(|text| show(Line { text, is_error: index == 1, is_temporary: false }));
    }
    let code = docker.exec(&exec).await?.exit_code;
    code.map(i64::from).ok_or_else(|| failure(format!("{name} has no result")))
}

/// Finds the lines in what arrives in pieces.
#[derive(Default)]
struct Lines {
    rest: Vec<u8>,
    /// The last character was a return. With a line feed after it, both are one end.
    has_returned: bool,
}

impl Lines {
    fn add(&mut self, data: &[u8], mut show: impl FnMut(&str, bool)) {
        for byte in data {
            let has_returned = std::mem::take(&mut self.has_returned);
            match byte {
                b'\n' => show(&self.take(), false),
                b'\r' => self.has_returned = true,
                byte => {
                    if has_returned {
                        show(&self.take(), true);
                    }
                    self.rest.push(*byte);
                }
            }
        }
        // Nobody should wait for the next line to see how far this one is.
        if self.has_returned && !self.rest.is_empty() {
            show(&String::from_utf8_lossy(&self.rest), true);
        }
    }

    fn take(&mut self) -> String {
        String::from_utf8_lossy(&std::mem::take(&mut self.rest)).into_owned()
    }

    /// The last line can be without an end.
    fn end(mut self, show: impl FnOnce(&str)) {
        if !self.rest.is_empty() {
            show(&self.take());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_lines_in_pieces() {
        let mut lines = Lines::default();
        let mut found = Vec::new();
        for piece in ["one\ntw", "o\r", "\n10%\r", "50%\rdo", "ne\n\nlast"] {
            lines.add(piece.as_bytes(), |text, is_temporary| {
                found.push((text.to_string(), is_temporary));
            });
        }
        lines.end(|text| found.push((text.into(), false)));
        let whole: Vec<&str> = found
            .iter()
            .filter(|(_, is_temporary)| !is_temporary)
            .map(|(text, _)| &**text)
            .collect();
        assert_eq!(whole, ["one", "two", "done", "", "last"]);
        let drawn: Vec<&str> = found
            .iter()
            .filter(|(_, is_temporary)| *is_temporary)
            .map(|(text, _)| &**text)
            .collect();
        assert_eq!(drawn, ["two", "10%", "10%", "50%"]);
    }
}
