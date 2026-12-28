//! Shows what happens to a project: on a terminal as lines that change, and otherwise as text or
//! JSON, one line for each event.

use super::block::{Block, TICK, status_color};
use crate::build;
use crate::failure::Result;
use crate::go::print::quote;
use crate::go::time::Time;
use crate::json::json;
use crate::output;
use crate::style::{BOLD, END, GREEN, RED};
use crate::sys::{self, ERRORS, OUTPUT};
use std::time::{Duration, Instant};
use wci_api::build::News;
use wci_api::environments::{Step, StepKind, StepStatus};
use wci_api::projects::{Level, Progress, Status};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Terminal,
    Plain,
    Json,
    Quiet,
}

/// What `--ansi`, `--progress` and the environment say about the output.
#[derive(Clone, Copy, Debug)]
pub struct Look {
    pub mode: Mode,
    /// For the output of containers.
    pub has_colors: bool,
    /// Notes that belong to no container go to the standard output, instead of the errors.
    pub info_to_output: bool,
}

impl Look {
    pub fn new(ansi: &str, progress: &str) -> Result<Look> {
        let given = match progress {
            "" => std::env::var("COMPOSE_PROGRESS").unwrap_or_default(),
            progress => progress.into(),
        };
        let mode = match given.as_str() {
            "" | "auto" if ansi == "never" || !sys::is_terminal(ERRORS) => Mode::Plain,
            "" | "auto" => Mode::Terminal,
            "tty" if ansi == "never" => {
                return Err("can't use --progress tty while ANSI support is disabled".into());
            }
            "tty" => Mode::Terminal,
            "plain" if ansi == "always" => {
                return Err("can't use --progress plain while ANSI support is forced".into());
            }
            "plain" => Mode::Plain,
            "quiet" | "none" => Mode::Quiet,
            "json" => Mode::Json,
            other => return Err(format!("unsupported --progress value {}", quote(other)).into()),
        };
        let is_wanted = ansi == "always" || ansi == "auto" && sys::is_terminal(OUTPUT);
        Ok(Look {
            mode,
            has_colors: is_wanted && !crate::style::is_unwanted(),
            info_to_output: super::is_on("COMPOSE_STATUS_STDOUT"),
        })
    }
}

pub struct Display {
    look: Look,
    block: Block,
    /// The steps of the images that are being built. The lines about the project wait until then.
    steps: Option<build::Display>,
    /// The same if the output of the containers has the terminal.
    lines: build::Lines,
    /// How many images are not done yet.
    building: usize,
    has_colors: bool,
    /// What goes on, for the headline. Empty between two operations.
    title: String,
    /// The output of the containers follows on the same terminal.
    is_attached: bool,
    /// What the last step of an environment was about.
    step: String,
    start: Instant,
    painted: Instant,
}

impl Display {
    pub fn new(look: Look, is_attached: bool) -> Display {
        let has_colors = !crate::style::is_unwanted();
        Display {
            look,
            block: Block::new(has_colors),
            steps: None,
            lines: build::Lines::default(),
            building: 0,
            has_colors,
            title: String::new(),
            is_attached,
            step: String::new(),
            start: Instant::now(),
            painted: Instant::now(),
        }
    }

    pub fn begin(&mut self, title: &str) {
        self.title = title.into();
    }

    /// When to call [`Display::step`] next, if the lines on the screen move.
    pub fn next(&self) -> Option<Duration> {
        self.is_moving().then(|| TICK.saturating_sub(self.painted.elapsed()))
    }

    /// Brings the screen up to date, but not more often than people can see.
    pub fn step(&mut self) {
        if self.painted.elapsed() >= TICK {
            self.paint();
        }
    }

    fn is_moving(&self) -> bool {
        self.steps.is_some() || self.look.mode == Mode::Terminal && !self.title.is_empty()
    }

    fn paint(&mut self) {
        if !self.is_moving() {
            return;
        }
        self.painted = Instant::now();
        if let Some(steps) = &mut self.steps {
            return steps.refresh();
        }
        let size = match sys::window_size(ERRORS) {
            Some(size) if size.rows > 0 && size.columns > 0 => {
                (size.rows.into(), size.columns.into())
            }
            _ => (24, 80),
        };
        let out = self.block.paint(&self.title, size, Instant::now());
        self.write(&out);
    }

    /// Leaves the last state on the screen. What comes now is below it.
    pub fn end(&mut self) {
        // If images are not done, something is wrong with them, and their steps say it.
        if !self.end_steps() {
            self.paint();
        }
        self.title.clear();
    }

    /// Whether this has the terminal, and not the output of the containers.
    pub fn is_open(&self) -> bool {
        !self.title.is_empty()
    }

    /// Shows the steps of an image. In a file, they are apart from the lines about the project. If
    /// containers have the terminal, this only returns the lines, to be printed among theirs.
    pub fn build(&mut self, news: &News) -> Vec<String> {
        if !self.is_open() {
            return self.lines.add(news);
        }
        let look = match self.look.mode {
            Mode::Terminal => build::Look::Screen,
            Mode::Plain => build::Look::Plain,
            Mode::Json => build::Look::Json,
            Mode::Quiet => return Vec::new(),
        };
        if self.steps.is_none() {
            let erased = self.block.erase();
            self.write(&erased);
        }
        self.steps.get_or_insert_with(|| build::Display::new(look, OUTPUT)).add(news);
        Vec::new()
    }

    /// Returns whether there were any.
    fn end_steps(&mut self) -> bool {
        let steps = self.steps.take();
        self.building = 0;
        steps.map(|mut steps| steps.end()).is_some()
    }

    pub fn show(&mut self, news: &Progress) {
        self.building = match &*news.text {
            "Building" => self.building + 1,
            "Built" => self.building.saturating_sub(1),
            _ => self.building,
        };
        if self.building == 0 {
            self.end_steps();
            self.lines = build::Lines::default();
        }
        let details = news.details.as_deref().unwrap_or_default();
        match self.look.mode {
            Mode::Quiet => {}
            Mode::Plain => self.write(&format!(" {} {} {details}\n", news.id, news.text)),
            Mode::Json => self.write(&(json_line(news) + "\n")),
            Mode::Terminal if news.id == "Compose" => {
                let text = self.painted(&[RED, BOLD], details);
                let file = if self.look.info_to_output { OUTPUT } else { ERRORS };
                output::write(file, format!("{text}\n").as_bytes());
            }
            Mode::Terminal => self.show_on_terminal(news, details),
        }
    }

    /// One line for each step on the way to an environment, in the words of wci.
    pub fn show_step(&mut self, step: &Step) {
        let name = match step.step {
            StepKind::Files => "Files",
            StepKind::Configuration => "Configuration",
            StepKind::Image => "Image",
            StepKind::Containers => "Containers",
            StepKind::Commands => "Commands",
            StepKind::Services => "Services",
        };
        // A file would get a line for each percent.
        let last = std::mem::replace(&mut self.step, format!("{name} {}", step.text));
        if self.look.mode != Mode::Terminal && last == self.step {
            return;
        }
        let percent = match (step.current, step.total) {
            (Some(current), Some(total)) if total > 0 => Some(100 * current / total),
            _ => None,
        };
        self.show(&Progress {
            id: name.into(),
            status: match step.status {
                StepStatus::Working => Status::Working,
                StepStatus::Done => Status::Done,
                StepStatus::Error => Status::Error,
            },
            text: step.text.clone(),
            details: percent.map(|percent| format!("{percent}%")),
            ..Progress::default()
        });
    }

    fn show_on_terminal(&mut self, news: &Progress, details: &str) {
        // While containers print, only what they do not show themselves is worth a line. Docker
        // Compose does the same for `restart` and `scale`, so there its lines never come to an end.
        let is_seen = matches!(news.text.as_str(), "Starting" | "Started");
        if is_seen && self.is_attached && self.title != "start" {
            return;
        }
        self.block.update(news, Instant::now());
        if self.title.is_empty() {
            let color = match status_color(news.status) {
                [] => &[GREEN][..],
                color => color,
            };
            let text = self.painted(color, &news.text);
            self.write(&format!("{} {text} {details}\n", news.id));
            self.block.leave();
        }
    }

    /// Prints something above the moving block, and draws the block again below it.
    pub fn above(&mut self, print: impl FnOnce()) {
        match &mut self.steps {
            Some(steps) => steps.erase(),
            None => {
                let erased = self.block.erase();
                self.write(&erased);
            }
        }
        print();
        self.paint();
    }

    /// What Docker Compose writes as a log line.
    pub fn message(&mut self, level: Level, text: &str) {
        let name = match level {
            Level::Info => "info",
            Level::Warning => "warning",
            Level::Error => "error",
        };
        let now = Time::now().local().rfc3339();
        let line = if self.look.mode == Mode::Json {
            // In the order of the alphabet, as Go writes maps.
            json!({ "level": name, "msg": text, "time": now }).to_string()
        } else if sys::is_terminal(ERRORS) {
            let color = match level {
                Level::Info => "\x1b[36m",
                Level::Warning => "\x1b[33m",
                Level::Error => "\x1b[31m",
            };
            let short = self.painted(&[color], &name.to_uppercase()[..4]);
            format!("{short}[{:04}] {text:<44} ", self.start.elapsed().as_secs())
        } else {
            format!("time={} level={name} msg={}", log_value(&now), log_value(text))
        };
        self.above(|| output::write(ERRORS, (line + "\n").as_bytes()));
    }

    fn painted(&self, codes: &[&str], text: &str) -> String {
        if self.has_colors { format!("{}{text}{END}", codes.concat()) } else { text.into() }
    }

    fn write(&self, text: &str) {
        if !text.is_empty() {
            output::write(ERRORS, text.as_bytes());
        }
    }
}

fn json_line(news: &Progress) -> String {
    let status = match news.status {
        Status::Working => "Working",
        Status::Done => "Done",
        Status::Warning => "Warning",
        Status::Error => "Error",
    };
    let mut line = json!({});
    let mut add = |name: &str, value: crate::json::Json| {
        if value != json!("") && value != json!(0) {
            line[name] = value;
        }
    };
    add("id", news.id.as_str().into());
    add("parent_id", news.parent.as_deref().unwrap_or_default().into());
    add("status", status.into());
    add("text", news.text.as_str().into());
    add("details", news.details.as_deref().unwrap_or_default().into());
    add("current", news.current.unwrap_or(0).into());
    add("total", news.total.unwrap_or(0).into());
    add("percent", news.percent.unwrap_or(0).into());
    line.to_string()
}

/// Everything but simple words needs quotes.
fn log_value(text: &str) -> String {
    let is_simple = |byte: u8| {
        byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'.' | b'_' | b'/' | b'@' | b'^' | b'+')
    };
    if !text.is_empty() && text.bytes().all(is_simple) { text.into() } else { quote(text) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_lines_for_programs() {
        let news = Progress {
            id: "4f4fb700ef54".into(),
            parent: Some("Image redis".into()),
            text: "Downloading".into(),
            current: Some(5),
            total: Some(10),
            percent: Some(50),
            ..Progress::default()
        };
        assert_eq!(
            json_line(&news),
            r#"{"id":"4f4fb700ef54","parent_id":"Image redis","status":"Working","text":"Downloading","current":5,"total":10,"percent":50}"#
        );
        assert_eq!(log_value("a-b"), "a-b");
        assert_eq!(log_value("a \"b\""), r#""a \"b\"""#);
    }
}
