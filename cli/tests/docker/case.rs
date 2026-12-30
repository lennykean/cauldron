//! The files with command lines.
//!
//! Each line of a file is one command line for a shell. Settings for the next line come before it:
//!
//!     @input y\n                 the standard input, otherwise it is empty
//!     @terminal 24 80            runs it on a terminal of this size
//!     @type "# " exit\n          types a text after the program has written something
//!     @env NAME=VALUE            for all the lines that follow
//!     @socket                    the engine has a Unix socket, for all the lines that follow
//!     @file NAME CONTENT         a file in the working folder, for all the lines that follow
//!     @| CONTENT                 one more line of that file
//!     @sort                      the order of the lines does not matter, or differs between systems
//!     @differs                   the messages are other ones than Docker's, on purpose
//!     @early                     all the lines that follow fail before our program asks the engine
//!                                anything. What Docker's client asks is not recorded

#[derive(Clone, Debug, Default)]
pub struct Case {
    pub line: String,
    pub input: String,
    /// Rows and columns.
    pub terminal: Option<(u16, u16)>,
    /// What to type, and after which text.
    pub typing: Vec<(String, String)>,
    pub variables: Vec<(String, String)>,
    pub files: Vec<(String, String)>,
    pub sort: bool,
    pub differs: bool,
    pub socket: bool,
    pub early: bool,
}

pub fn read(text: &str) -> Vec<Case> {
    let mut cases = Vec::new();
    let mut next = Case::default();
    for line in text.lines() {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some(setting) = line.strip_prefix('@') else {
            let mut case = next.clone();
            case.line = line.into();
            cases.push(case);
            (next.input, next.terminal, next.typing) = Default::default();
            (next.sort, next.differs) = (false, false);
            continue;
        };
        let (word, rest) = setting.split_once(' ').unwrap_or((setting, ""));
        match word {
            "input" => next.input = unescape(rest),
            "terminal" => {
                let (rows, columns) = rest.split_once(' ').unwrap();
                next.terminal = Some((rows.parse().unwrap(), columns.parse().unwrap()));
            }
            "type" => {
                let rest = rest.strip_prefix('"').unwrap();
                let (after, text) = rest.split_once("\" ").unwrap();
                next.typing.push((unescape(after), unescape(text)));
            }
            "env" => {
                let (name, value) = rest.split_once('=').unwrap();
                next.variables.retain(|(other, _)| other != name);
                next.variables.push((name.into(), value.into()));
            }
            "file" => {
                let (name, content) = rest.split_once(' ').unwrap_or((rest, ""));
                next.files.retain(|(other, _)| other != name);
                next.files.push((name.into(), unescape(content)));
            }
            "|" => {
                let (_, content) = next.files.last_mut().expect("a file comes first");
                let end = if content.ends_with('\n') { "" } else { "\n" };
                content.push_str(&format!("{end}{rest}\n"));
            }
            "sort" => next.sort = true,
            "socket" => next.socket = true,
            "early" => next.early = true,
            "differs" => next.differs = true,
            _ => panic!("unknown setting: {line}"),
        }
    }
    cases
}

fn unescape(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text.chars();
    while let Some(char) = rest.next() {
        if char != '\\' {
            out.push(char);
            continue;
        }
        match rest.next() {
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            Some('t') => out.push('\t'),
            // The control characters: `\^C` is what Ctrl+C types.
            Some('^') => out.push((rest.next().unwrap() as u8 & 0x1f) as char),
            Some(other) => out.push(other),
            None => {}
        }
    }
    out
}
