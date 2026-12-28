//! What a terminal shows during a build: a line for each step, and below the ones that run the end
//! of what their programs print. It looks like that of BuildKit:
//!
//! ```text
//! [+] Building 2.1s (3/5)
//!  => [1/5] FROM docker.io/library/node:22                                  0.0s
//!  => CACHED [2/5] WORKDIR /app                                             0.0s
//!  => [3/5] RUN npm ci                                                      1.9s
//!  => => # added 65 packages, and audited 66 packages in 2s
//! ```

use super::trace::{Part, Step, Trace};
use crate::canvas::{Canvas, Color, Line, cut};
use crate::go::table::{char_width, width};
use crate::style::{BLUE, FAINT, RED, YELLOW};
use std::time::{Duration, Instant};

/// How often something moves.
pub const TICK: Duration = Duration::from_millis(100);

/// Of a program that runs, only the last lines are on the screen.
const MOST_LINES: usize = 6;
/// They only come if there is more room than this.
const ROOM_FOR_LINES: usize = 9;
/// Names that are shorter than this say nothing.
const NARROWEST: usize = 12;

pub struct Screen {
    canvas: Canvas,
    begin: Instant,
    has_colors: bool,
}

/// The line of a step, or of a part of it.
struct Row {
    text: String,
    is_over: bool,
    /// The last lines that its program has printed.
    output: Vec<String>,
}

impl Screen {
    pub fn new(has_colors: bool, now: Instant) -> Screen {
        Screen { canvas: Canvas::default(), begin: now, has_colors }
    }

    /// What to write so that the screen shows the current state. `size` is in rows and columns. In
    /// the end, all steps are shown, even if there are more than the terminal has lines.
    pub fn paint(
        &mut self,
        trace: &Trace,
        size: (usize, usize),
        now: Instant,
        is_end: bool,
    ) -> String {
        let lines = self.lines(trace, size, now, is_end);
        self.canvas.paint(lines, size.1)
    }

    /// Takes everything off the screen again, so that something else can come before it.
    pub fn erase(&mut self) -> String {
        self.canvas.erase()
    }

    fn lines(
        &self,
        trace: &Trace,
        (rows, columns): (usize, usize),
        now: Instant,
        is_end: bool,
    ) -> Vec<String> {
        let over = trace.steps.iter().filter(|step| step.is_over()).count();
        let total = trace.steps.len();
        let mut head = Line::new(columns, self.has_colors);
        let seconds = now.saturating_duration_since(self.begin).as_secs_f64();
        head.add(&format!("[+] Building {seconds:.1}s ({over}/{total})"), &[]);
        if is_end && over == total && total > 0 {
            head.add(" FINISHED", &[]);
        }

        let steps: Vec<&Step> = trace.begun.iter().map(|&at| &trace.steps[at]).collect();
        // Where the row of each step is.
        let mut places = Vec::new();
        let mut all: Vec<Row> = Vec::new();
        for step in &steps {
            places.push(all.len());
            all.extend(self.step(step, columns, now));
            all.extend(step.parts.iter().filter_map(|part| self.part(part, columns, now)));
        }
        if !is_end {
            // The cursor needs a line, too.
            let room = rows.saturating_sub(2);
            let mut free = room.saturating_sub(all.iter().filter(|row| !row.is_over).count());
            let mut talking: Vec<usize> = (0..steps.len())
                .filter(|&at| steps[at].printed > 0 && !steps[at].is_over())
                .collect();
            talking.sort_by_key(|&at| std::cmp::Reverse(steps[at].printed));
            let mut lines = 0;
            for at in talking {
                if free <= ROOM_FOR_LINES {
                    break;
                }
                let Some(row) = all.get_mut(places[at]) else { continue };
                row.output = self.output(steps[at], columns);
                lines += row.output.len();
                free -= ROOM_FOR_LINES;
            }
            all = that_fit(all, room.saturating_sub(lines));
        }
        let mut lines = vec![head.end()];
        for row in all {
            lines.push(row.text);
            lines.extend(row.output);
        }
        lines
    }

    fn step(&self, step: &Step, columns: usize, now: Instant) -> Option<Row> {
        let (word, color): (&str, Color) = match &*step.error {
            _ if step.is_canceled() => ("CANCELED ", &[YELLOW]),
            "" if step.is_cached => ("CACHED ", &[BLUE]),
            "" => ("", &[BLUE]),
            _ => ("ERROR ", &[RED]),
        };
        let name = format!("{word}{}", step.name.replace(['\t', '\n'], " "));
        self.row(&name, "", step.seconds(now), color, step.is_over(), columns)
    }

    fn part(&self, part: &Part, columns: usize, now: Instant) -> Option<Row> {
        let name = format!("=> {}", part.name());
        let seconds = part.seconds_until(now);
        self.row(&name, &part.size(), seconds, &[BLUE], part.is_over(), columns)
    }

    /// A name, what is known about its size, and how long it has taken at the right side. Without
    /// enough room for that, there is no row.
    fn row(
        &self,
        name: &str,
        size: &str,
        seconds: f64,
        color: Color,
        is_over: bool,
        columns: usize,
    ) -> Option<Row> {
        const START: &str = " => ";
        let seconds = if seconds < 0.05 { 0.0 } else { seconds };
        let timer = format!(" {seconds:.1}s");
        // The last column stays empty, and there is always a space before the time.
        let end = columns.checked_sub(timer.len() + 2)?;
        let mut left = end.checked_sub(START.len())?;
        let mut size = size.to_owned();
        if !size.is_empty() && left + size.len() > 20 {
            left = left.checked_sub(size.len() + 1)?;
            size.insert(0, ' ');
        } else {
            size.clear();
        }
        if left < NARROWEST {
            return None;
        }
        let text = format!("{START}{}{size}", cut(name, left));
        let spaces = " ".repeat(end + 1 - width(&text));
        let mut line = Line::new(columns, self.has_colors);
        line.add(&format!("{text}{spaces}{timer}"), if is_over { color } else { &[] });
        Some(Row { text: line.end(), is_over, output: Vec::new() })
    }

    /// What the program of a step has printed last.
    fn output(&self, step: &Step, columns: usize) -> Vec<String> {
        const MARGIN: usize = 10;
        let columns_of_text = columns.saturating_sub(MARGIN).max(1);
        let mut lines: Vec<String> = Vec::new();
        for line in step.lines.iter().rev() {
            if lines.len() >= MOST_LINES {
                break;
            }
            let text = visible(line.split_once(' ').map_or("", |(_time, text)| text));
            let pieces = pieces(&text, columns_of_text);
            lines.extend(pieces.into_iter().rev().filter(|piece| !piece.trim().is_empty()));
        }
        lines.truncate(MOST_LINES);
        lines.reverse();
        let show = |text: String| {
            let mut line = Line::new(columns, self.has_colors);
            line.add(&format!(" => => # {text}"), &[FAINT]);
            line.end()
        };
        lines.into_iter().map(show).collect()
    }
}

/// The last rows, as many as there is room for. What still runs takes the place of what is over.
fn that_fit(mut all: Vec<Row>, room: usize) -> Vec<Row> {
    let too_many = all.len().saturating_sub(room);
    if too_many == 0 {
        return all;
    }
    let last = all.split_off(too_many);
    let mut running: Vec<Row> = all.into_iter().filter(|row| !row.is_over).collect();
    let mut wanted = running.len();
    let mut kept = Vec::new();
    for row in last {
        if !row.is_over || wanted == 0 {
            kept.push(row);
        }
        wanted = wanted.saturating_sub(1);
    }
    let free = room - kept.len();
    let mut rows = running.split_off(running.len().saturating_sub(free));
    rows.extend(kept);
    rows
}

/// A long line, as a terminal breaks it.
fn pieces(text: &str, columns: usize) -> Vec<String> {
    let mut pieces = vec![String::new()];
    let mut used = 0;
    for char in text.chars() {
        let wide = char_width(char);
        if used + wide > columns && used > 0 {
            pieces.push(String::new());
            used = 0;
        }
        used += wide;
        pieces.last_mut().unwrap().push(char);
    }
    pieces
}

/// What a terminal would show of a line in the end: without colours, and only what comes after the
/// program has gone back to the start of the line.
fn visible(line: &str) -> String {
    let line = line.trim_end_matches('\r');
    let line = line.rsplit('\r').next().unwrap_or(line);
    let mut out = String::new();
    let mut rest = line.chars().peekable();
    while let Some(char) = rest.next() {
        match char {
            '\x1b' => {
                // A sequence such as `ESC [ 1 ; 32 m` ends with a letter.
                if rest.next_if_eq(&'[').is_some() {
                    while rest.next().is_some_and(|char| !('@'..='~').contains(&char)) {}
                } else {
                    rest.next();
                }
            }
            '\t' => out.push_str(&" ".repeat(8 - width(&out) % 8)),
            char if char.is_control() => {}
            char => out.push(char),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::base64;
    use crate::build::RECORDED;
    use wci_api::build::{Log, News, Status, Vertex};

    #[test]
    fn draws_like_buildkit() {
        for (news, _, expected) in RECORDED {
            let mut trace = Trace::default();
            let now = Instant::now();
            for line in news.lines() {
                trace.add(&serde_json::from_str(line).unwrap(), now);
            }
            let lines = Screen::new(false, now).lines(&trace, (10, 80), now, true);
            let mut out: String = lines.iter().map(|line| format!("{line}\n")).collect();
            out += &trace.failures(usize::MAX);
            assert_eq!(out, expected);
        }
    }

    fn vertex(id: &str, started: Option<&str>, completed: Option<&str>) -> Vertex {
        let time = |second: &str| format!("2026-12-23T18:00:{second}Z");
        Vertex {
            digest: id.into(),
            name: format!("[{id}] RUN make {id}"),
            started: started.map(time),
            completed: completed.map(time),
            ..Vertex::default()
        }
    }

    fn log(id: &str, text: &str) -> Log {
        let timestamp = "2026-12-23T18:00:01.5Z".into();
        let data = base64::encode(text.as_bytes());
        Log { vertex: id.into(), stream: 1, data, timestamp }
    }

    #[test]
    fn shows_steps_and_their_output() {
        let now = Instant::now();
        let mut trace = Trace::default();
        let mut screen = Screen::new(false, now);
        let vertexes = vec![
            vertex("1/3", Some("00"), Some("01.25")),
            vertex("2/3", Some("01"), None),
            vertex("3/3", None, None),
        ];
        let status = Status {
            id: "extracting 4f4fb700ef54".into(),
            vertex: "1/3".into(),
            total: 30_000_000,
            current: 1_200_000,
            timestamp: "2026-12-23T18:00:01Z".into(),
            started: Some("2026-12-23T18:00:00Z".into()),
            completed: Some("2026-12-23T18:00:01Z".into()),
            ..Status::default()
        };
        let text = "one\n\n\x1b[32mtwo\x1b[0m\nand a line that is longer than the screen is wide\n 10%\r 20%";
        let news = News {
            vertexes,
            logs: vec![log("2/3", text)],
            statuses: vec![status],
            ..News::default()
        };
        trace.add(&news, now);
        let later = now + Duration::from_millis(2500);
        assert_eq!(
            screen.lines(&trace, (24, 50), later, false),
            [
                "[+] Building 2.5s (1/3)",
                " => [1/3] RUN make 1/3                       1.2s",
                " => => extracting 4f4fb700 1.20MB / 30.00MB  1.0s",
                " => [2/3] RUN make 2/3                       2.5s",
                " => => # one",
                " => => # two",
                " => => # and a line that is longer than the scree",
                " => => # n is wide",
                " => => #  20%",
            ]
        );
        // Without much room there is no output, and what is over leaves first.
        assert_eq!(
            screen.lines(&trace, (4, 50), later, false),
            [
                "[+] Building 2.5s (1/3)",
                " => => extracting 4f4fb700 1.20MB / 30.00MB  1.0s",
                " => [2/3] RUN make 2/3                       2.5s",
            ]
        );
        assert!(!screen.paint(&trace, (24, 60), later, false).is_empty());
        assert_eq!(screen.paint(&trace, (24, 60), later, false), "");
        for (rows, columns) in [(1, 1), (2, 8), (3, 20), (0, 0)] {
            let lines = screen.lines(&trace, (rows, columns), later, false);
            assert!(lines.iter().all(|line| width(line) <= columns), "{columns}: {lines:?}");
            assert!(lines.len() <= rows.max(1), "{rows}: {lines:?}");
        }
    }

    #[test]
    fn keeps_what_runs_on_the_screen() {
        let row = |text: &str| Row {
            text: text.into(),
            is_over: text.starts_with("done"),
            output: Vec::new(),
        };
        let texts = |rows: &[&str], room| -> Vec<String> {
            let rows = that_fit(rows.iter().map(|text| row(text)).collect(), room);
            rows.into_iter().map(|row| row.text).collect()
        };
        assert_eq!(texts(&["done 1", "runs 2"], 2), ["done 1", "runs 2"]);
        assert_eq!(texts(&["done 1", "runs 2", "done 3", "done 4"], 2), ["runs 2", "done 4"]);
        assert_eq!(texts(&["runs 1", "runs 2", "done 3", "runs 4"], 2), ["runs 2", "runs 4"]);
        assert_eq!(texts(&["runs 1", "runs 2"], 0), Vec::<String>::new());
    }

    #[test]
    fn shows_every_step_in_the_end() {
        let now = Instant::now();
        let mut trace = Trace::default();
        let vertexes = (0..40).map(|at| vertex(&at.to_string(), Some("00"), Some("01"))).collect();
        trace.add(&News { vertexes, ..News::default() }, now);
        let screen = Screen::new(false, now);
        assert_eq!(screen.lines(&trace, (10, 80), now, false).len(), 9);
        let lines = screen.lines(&trace, (10, 80), now, true);
        assert_eq!((lines.len(), &*lines[0]), (41, "[+] Building 0.0s (40/40) FINISHED"));
    }
}
