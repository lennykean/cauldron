//! What is different between two clients, without what is different each time.

use crate::case::Case;
use crate::exchange::Step;
use crate::run::Outcome;
use std::path::Path;

/// Compares with a recording. All IDs and names are the same, unless they are from another run.
pub fn recorded(
    case: &Case,
    step: &Step,
    outcome: &Outcome,
    requests: Vec<String>,
    from_another_run: bool,
) -> Option<String> {
    // Docker will remove its old builder some day. Ours stays.
    let err = step
        .err
        .split_inclusive("\n\n")
        .filter(|part| !part.starts_with("DEPRECATED: The legacy builder"));
    let expected = Outcome { code: step.code, out: step.out.clone(), err: err.collect() };
    let plain = |text: &str| match from_another_run {
        true => without_names(&without_times(&without_dates(&without_log_times(text)))),
        false => without_times(text),
    };
    let mut problems = differences(case, &expected, outcome, &plain);
    problems.extend(requests);
    report(case, problems)
}

/// Compares what happened with two real engines, which give everything other names.
pub fn live(case: &Case, step: &Step, other: &Step) -> Option<String> {
    let outcome =
        |step: &Step| Outcome { code: step.code, out: step.out.clone(), err: step.err.clone() };
    let plain = |text: &str| without_names(&without_times(&without_dates(text)));
    report(case, differences(case, &outcome(step), &outcome(other), &plain))
}

fn report(case: &Case, problems: Vec<String>) -> Option<String> {
    let problems: Vec<_> = problems.iter().map(|problem| format!("  - {problem}")).collect();
    (!problems.is_empty()).then(|| format!("{}\n{}", case.line, problems.join("\n")))
}

fn differences(
    case: &Case,
    expected: &Outcome,
    actual: &Outcome,
    plain: &dyn Fn(&str) -> String,
) -> Vec<String> {
    let mut problems = Vec::new();
    if expected.code != actual.code {
        problems.push(format!("exit code {} instead of {}", actual.code, expected.code));
    }
    let pairs = [("output", &expected.out, &actual.out), ("errors", &expected.err, &actual.err)];
    for (name, expected, actual) in pairs {
        let lines = |text: &str| {
            let mut lines: Vec<String> = plain(text).split('\n').map(str::to_owned).collect();
            if case.sort {
                lines.sort();
            }
            lines
        };
        let (expected, actual) = (lines(expected), lines(actual));
        if expected == actual || case.differs {
            continue;
        }
        let first = expected.iter().zip(&actual).take_while(|(a, b)| a == b).count();
        // Of long lines only the part around the difference.
        let same = expected
            .get(first)
            .zip(actual.get(first))
            .map_or(0, |(a, b)| a.chars().zip(b.chars()).take_while(|(a, b)| a == b).count());
        let from = if same > 200 { same - 50 } else { 0 };
        let most = std::env::var("CAULDRON_LINES").map_or(6, |count| count.parse().unwrap());
        let show = |lines: &[String]| -> String {
            let part = lines.iter().skip(first).take(most);
            part.map(|line| {
                format!("\n      {:?}", line.chars().skip(from).take(300).collect::<String>())
            })
            .collect()
        };
        problems.push(format!(
            "other {name} from line {}, expected:{}\n    but it was:{}",
            first + 1,
            show(&expected),
            show(&actual)
        ));
    }
    problems
}

/// The address of the engine and the folder are other ones each time.
pub fn without_place(text: &str, address: &str, folder: &Path) -> String {
    let text = text.replace(&*folder.to_string_lossy(), "/place");
    match address.trim_start_matches("tcp://") {
        "" => text,
        address => text.replace(address, "127.0.0.1:2375"),
    }
}

/// Docker Compose writes `time="2026-01-02T13:23:37-05:00" level=warning msg="..."`.
fn without_log_times(text: &str) -> String {
    let lines = text.split('\n').map(|line| match line.split_once(" level=") {
        Some((time, rest)) if time.starts_with("time=") => format!("time=TIME level={rest}"),
        _ => line.into(),
    });
    lines.collect::<Vec<_>>().join("\n")
}

/// `2026-01-02T13:23:37.123456789Z`, as the API writes times. Not all engines know the nanoseconds.
fn without_dates(text: &str) -> String {
    const SHAPE: &str = "0000-00-00T00:00:00";
    let is_date = |text: &str| {
        let fits = |(byte, shape): (u8, u8)| match shape {
            b'0' => byte.is_ascii_digit(),
            shape => byte == shape,
        };
        text.len() > SHAPE.len() && text.bytes().zip(SHAPE.bytes()).all(fits)
    };
    let mut out = String::new();
    let mut rest = text;
    while let Some((at, _)) = rest.char_indices().find(|(at, _)| is_date(&rest[*at..])) {
        out += &rest[..at];
        out += "DATE";
        let is_fraction = |char: char| char.is_ascii_digit() || char == '.';
        rest = rest[at + SHAPE.len()..].trim_start_matches(is_fraction);
    }
    out + rest
}

/// `3 minutes ago` depends on now. The width of its column does, too.
fn without_times(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    let mut has_time = false;
    let mut in_word = false;
    while let Some(char) = rest.chars().next() {
        let length = if in_word { 0 } else { duration(rest) };
        if length > 0 {
            has_time = true;
            out.push_str("TIME");
            rest = &rest[length..];
            in_word = true;
            continue;
        }
        out.push(char);
        in_word = char.is_ascii_alphanumeric();
        rest = &rest[char.len_utf8()..];
    }
    if has_time { squeeze(&out) } else { out }
}

/// How long the duration is that `text` begins with.
fn duration(text: &str) -> usize {
    const UNITS: &[&str] = &["second", "minute", "hour", "day", "week", "month", "year"];
    let fixed = ["Less than a second", "About a minute", "About an hour"];
    if let Some(found) = fixed.iter().find(|fixed| text.starts_with(**fixed)) {
        return found.len();
    }
    let digits = text.chars().take_while(char::is_ascii_digit).count();
    let Some(unit) = text[digits..].strip_prefix(' ').filter(|_| digits > 0) else { return 0 };
    let Some(name) = UNITS.iter().find(|name| unit.starts_with(**name)) else { return 0 };
    digits + 1 + name.len() + usize::from(unit[name.len()..].starts_with('s'))
}

fn squeeze(text: &str) -> String {
    let mut out = text.to_owned();
    while out.contains("   ") {
        out = out.replace("   ", "  ");
    }
    out
}

/// IDs and the names that Docker invents, such as `sleepy_turing`.
fn without_names(text: &str) -> String {
    let mut out = String::new();
    let mut word = String::new();
    for char in text.chars().chain(['\0']) {
        if char.is_ascii_alphanumeric() || char == '_' {
            word.push(char);
            continue;
        }
        let is_id =
            matches!(word.len(), 10 | 12 | 64) && word.chars().all(|c| c.is_ascii_hexdigit());
        let is_name = word.split_once('_').is_some_and(|(first, second)| {
            [first, second]
                .iter()
                .all(|part| part.len() > 2 && part.chars().all(|c| c.is_ascii_lowercase()))
        });
        match (is_id, is_name) {
            (true, _) => out.push_str("ID"),
            (_, true) => out.push_str("NAME"),
            _ => out.push_str(&word),
        }
        word.clear();
        out.extend(Some(char).filter(|char| *char != '\0'));
    }
    squeeze(&out)
}
