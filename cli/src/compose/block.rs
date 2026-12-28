//! What a terminal shows while a project changes: one line for each container, network, volume and
//! image, which stays where it is while its state changes. It looks like that of Docker Compose:
//!
//! ```text
//! [+] up 2/3
//!  ✔ Network counter_default   Created   0.1s
//!  ✔ Container counter-db-1    Healthy   5.2s
//!  ⠙ Image redis [⣿⣿⡀] 1.2MB / 30MB Pulling   1.3s
//! ```

use crate::canvas::{Canvas, Color, Line, shortened};
use crate::go::table::width;
use crate::go::units::human_size;
use crate::style::{BLUE, BOLD, GREEN, RED, YELLOW};
use std::time::{Duration, Instant};
use wci_api::projects::{Progress, Status};

/// How often something moves.
pub const TICK: Duration = Duration::from_millis(100);

const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
/// How much of one layer is there, from nothing to all of it.
const LEVELS: [&str; 9] = ["⠀", "⡀", "⣀", "⣄", "⣤", "⣦", "⣶", "⣷", "⣿"];

/// A space, a sign, and a space.
const MARGIN: usize = 3;
const NARROWEST_ID: usize = 10;
/// Longer states do not make the space for the names smaller.
const WIDEST_STATUS: usize = 20;

pub struct Block {
    items: Vec<Item>,
    canvas: Canvas,
    has_colors: bool,
}

struct Item {
    id: String,
    /// The first parent that was named. Several images can have the same layer, and what comes for
    /// the others is the same once more.
    parent: Option<String>,
    parents: Vec<String>,
    status: Status,
    text: String,
    details: String,
    current: u64,
    total: u64,
    percent: u32,
    began: Instant,
    ended: Option<Instant>,
}

impl Item {
    fn is_over(&self) -> bool {
        self.status != Status::Working
    }

    fn seconds(&self, now: Instant) -> f64 {
        let end = if self.is_over() { self.ended.unwrap_or(self.began) } else { now };
        end.saturating_duration_since(self.began).as_secs_f64()
    }

    fn sign(&self, now: Instant) -> (&'static str, Color) {
        match self.status {
            Status::Done => ("✔", &[GREEN]),
            Status::Warning => ("!", &[YELLOW, BOLD]),
            Status::Error => ("✘", &[RED, BOLD]),
            Status::Working => {
                let ticks = now.saturating_duration_since(self.began).as_millis()
                    / TICK.as_millis()
                    % SPINNER.len() as u128;
                (SPINNER[ticks as usize], &[YELLOW])
            }
        }
    }
}

pub fn status_color(status: Status) -> Color {
    match status {
        Status::Done => &[GREEN],
        Status::Warning => &[YELLOW, BOLD],
        Status::Error => &[RED, BOLD],
        Status::Working => &[],
    }
}

impl Block {
    pub fn new(has_colors: bool) -> Block {
        Block { items: Vec::new(), canvas: Canvas::default(), has_colors }
    }

    /// Takes in what is new about one thing.
    pub fn update(&mut self, new: &Progress, now: Instant) {
        let at = self.items.iter().position(|item| item.id == new.id).unwrap_or_else(|| {
            self.items.push(Item {
                id: new.id.clone(),
                parent: new.parent.clone(),
                parents: Vec::new(),
                status: Status::Working,
                text: String::new(),
                details: String::new(),
                current: 0,
                total: 0,
                percent: 0,
                began: now,
                ended: None,
            });
            self.items.len() - 1
        });
        let item = &mut self.items[at];
        if let Some(parent) = &new.parent {
            if !item.parents.contains(parent) {
                item.parents.push(parent.clone());
            }
            if item.parent.as_ref() != Some(parent) {
                return;
            }
        }
        if new.status != Status::Working && !item.is_over() {
            item.ended = Some(now);
        }
        item.status = new.status;
        item.text.clone_from(&new.text);
        item.details = new.details.clone().unwrap_or_default();
        // News can overtake each other, but a bar never goes back.
        item.total = item.total.max(new.total.unwrap_or(0));
        item.current = item.current.max(new.current.unwrap_or(0));
        item.percent = item.percent.max(new.percent.unwrap_or(0));
    }

    /// From now on, everything is below what is on the screen.
    pub fn leave(&mut self) {
        self.canvas.leave();
    }

    /// Takes the lines off the screen again, so that something else can come before them.
    pub fn erase(&mut self) -> String {
        self.canvas.erase()
    }

    /// What to write so that the screen shows the current state. `size` is in rows and columns.
    pub fn paint(&mut self, title: &str, size: (usize, usize), now: Instant) -> String {
        if self.items.is_empty() {
            return String::new();
        }
        let lines = self.lines(title, size, now);
        self.canvas.paint(lines, size.1)
    }

    fn lines(&self, title: &str, (rows, columns): (usize, usize), now: Instant) -> Vec<String> {
        let done = self.items.iter().filter(|item| item.is_over()).count();
        let mut head = Line::new(columns, self.has_colors);
        head.add(&format!("[+] {title} {done}/{}", self.items.len()), &[]);
        let mut lines = vec![head.end()];
        let mut shown: Vec<Row> = self
            .items
            .iter()
            .filter(|item| item.parents.is_empty())
            .map(|item| self.row(item, now))
            .collect();
        let most = rows.saturating_sub(2).max(1);
        let count = shown.len();
        if count > most {
            shown.truncate(most - 1);
        }
        let (left, timer) = widths(&shown, columns);
        lines.extend(shown.iter().map(|row| row.line(left, timer, columns, self.has_colors)));
        if count > most {
            let mut more = Line::new(columns, self.has_colors);
            more.add(&format!(" ... {} more", count - shown.len()), &[]);
            lines.push(more.end());
        }
        if rows > 0 {
            lines.truncate(rows);
        }
        lines
    }

    fn row(&self, item: &Item, now: Instant) -> Row {
        let mut levels = String::new();
        let mut sizes = String::new();
        if !item.is_over() {
            let parts: Vec<&Item> =
                self.items.iter().filter(|part| part.parents.contains(&item.id)).collect();
            for part in &parts {
                levels += LEVELS[(LEVELS.len() - 1) * part.percent.min(100) as usize / 100];
            }
            let total: u64 = parts.iter().map(|part| part.total).sum();
            let current: u64 = parts.iter().map(|part| part.current).sum();
            // As long as the size of one part is not known, a sum would be wrong.
            if total > 0 && !parts.iter().any(|part| !part.is_over() && part.total == 0) {
                let (current, total) = (human_size(current as f64), human_size(total as f64));
                sizes = format!(" {current:>7} / {total:<7}");
            }
        }
        Row {
            sign: item.sign(now),
            id: item.id.clone(),
            levels,
            sizes,
            status: item.text.clone(),
            status_color: status_color(item.status),
            details: item.details.clone(),
            timer: format!("{:.1}s", item.seconds(now)),
        }
    }
}

struct Row {
    sign: (&'static str, Color),
    id: String,
    /// One character for each layer.
    levels: String,
    sizes: String,
    status: String,
    status_color: Color,
    details: String,
    timer: String,
}

/// How wide the column with the names is, and the one with the times.
fn widths(rows: &[Row], columns: usize) -> (usize, usize) {
    let widest = |of: fn(&Row) -> usize| rows.iter().map(of).max().unwrap_or(0);
    let timer = widest(|row| width(&row.timer));
    let status = widest(|row| width(&row.status)).min(WIDEST_STATUS);
    let left = widest(|row| row.left() + width(&row.sizes));
    let room = columns.saturating_sub(MARGIN + status + 2 + timer).max(NARROWEST_ID);
    (left.min(room), timer)
}

impl Row {
    /// The name and the layers, without their sizes.
    fn left(&self) -> usize {
        let levels = if self.levels.is_empty() { 0 } else { 3 + width(&self.levels) };
        width(&self.id) + levels
    }

    /// If there is not enough space, the sizes go first, and then ends of texts.
    fn line(&self, left: usize, timer: usize, columns: usize, has_colors: bool) -> String {
        let mut line = Line::new(columns, has_colors);
        line.add(" ", &[]);
        line.add(self.sign.0, self.sign.1);
        line.add(" ", &[]);
        let own = self.left();
        let fits = own + width(&self.sizes) <= left;
        if own > left {
            let room = left.saturating_sub(own - width(&self.id)).max(NARROWEST_ID - 3);
            line.add(&shortened(&self.id, room), &[]);
        } else {
            line.add(&self.id, &[]);
        }
        if !self.levels.is_empty() {
            line.add(" [", &[]);
            line.add(&self.levels, &[GREEN]);
            line.add("]", &[]);
        }
        if fits {
            line.add(&self.sizes, &[]);
        }
        line.fill(MARGIN + left);
        let room = |line: &Line| columns.saturating_sub(line.used + timer + 2);
        if room(&line) > 0 {
            let status = shortened(&self.status, room(&line));
            line.add(" ", &[]);
            line.add(&status, self.status_color);
        }
        if !self.details.is_empty() && room(&line) >= 5 {
            let details = shortened(&self.details, room(&line) - 1);
            line.add(" ", &[]);
            line.add(&details, &[]);
        }
        line.fill(columns.saturating_sub(width(&self.timer)));
        line.add(&self.timer, &[BLUE]);
        line.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn news(id: &str, text: &str, status: Status) -> Progress {
        Progress { id: id.into(), text: text.into(), status, ..Progress::default() }
    }

    fn layer(id: &str, image: &str, current: u64, total: u64) -> Progress {
        Progress {
            parent: Some(image.into()),
            current: Some(current),
            total: Some(total),
            percent: Some((current * 100 / total) as u32),
            ..news(id, "Downloading", Status::Working)
        }
    }

    #[test]
    fn shows_one_line_for_each_thing() {
        let start = Instant::now();
        let later = start + Duration::from_millis(1250);
        let mut block = Block::new(false);
        block.update(&news("Network counter_default", "Creating", Status::Working), start);
        block.update(&news("Network counter_default", "Created", Status::Done), later);
        block.update(&news("Image redis", "Pulling", Status::Working), start);
        block.update(&layer("a1", "Image redis", 500_000, 1_000_000), start);
        block.update(&layer("a2", "Image redis", 1_000_000, 1_000_000), start);
        // Another image has the same layer.
        block.update(&news("Image web", "Pulling", Status::Working), start);
        block.update(&layer("a1", "Image web", 900_000, 1_000_000), start);
        let lines = block.lines("up", (24, 80), later);
        assert_eq!(
            lines,
            [
                "[+] up 1/5".to_owned(),
                format!(" ✔ Network counter_default            Created{}1.2s", " ".repeat(31)),
                format!(" ⠹ Image redis [⣤⣿]   1.5MB / 2MB     Pulling{}1.2s", " ".repeat(31)),
                format!(" ⠹ Image web [⣤]   500kB / 1MB        Pulling{}1.2s", " ".repeat(31)),
            ]
        );
        assert!(lines.iter().skip(1).all(|line| width(line) == 80), "{lines:?}");
    }

    #[test]
    fn only_paints_what_has_changed() {
        let now = Instant::now();
        let mut block = Block::new(true);
        block.update(&news("Container a", "Created", Status::Done), now);
        block.update(&news("Container b", "Creating", Status::Working), now);
        let first = block.paint("up", (24, 60), now);
        assert!(first.starts_with("\x1b[?25l\x1b[0G\x1b[2K[+] up 1/2\n"), "{first:?}");
        assert!(first.contains("\x1b[2K \x1b[32m✔\x1b[0m Container a \x1b[32mCreated\x1b[0m"));
        assert_eq!(block.paint("up", (24, 60), now), "");
        block.update(&news("Container b", "Created", Status::Done), now);
        let second = block.paint("up", (24, 60), now);
        // The line of the first container stays as it is.
        assert!(second.starts_with("\x1b[?25l\x1b[3A\x1b[0G\x1b[2K[+] up 2/2\n\n\x1b[2K"));
    }

    #[test]
    fn fits_into_small_terminals() {
        let now = Instant::now();
        let mut block = Block::new(false);
        for index in 0..10 {
            let id = format!("Container a-project-with-a-long-name-service-{index}");
            block.update(&news(&id, "Creating", Status::Working), now);
        }
        for (rows, columns) in [(5, 40), (24, 20), (3, 8), (1, 80), (2, 1)] {
            let lines = block.lines("up", (rows, columns), now);
            assert!(lines.len() <= rows, "{rows}: {lines:?}");
            assert!(lines.iter().all(|line| width(line) <= columns), "{columns}: {lines:?}");
        }
        let lines = block.lines("up", (5, 40), now);
        assert_eq!(lines[1], " ⠋ Container a-project-... Creating 0.0s");
        assert_eq!(lines.last().unwrap(), " ... 8 more");
    }

    /// From the tests of Docker Compose.
    #[test]
    fn looks_like_docker_compose() {
        let start = Instant::now();
        let later = start + Duration::from_secs(2);
        let mut block = Block::new(false);
        let (nginx, postgres) = (
            "Image docker.io/library/nginx-long-name",
            "Image docker.io/library/postgres-database",
        );
        block.update(&news(nginx, "Pulling", Status::Working), start);
        block.update(&news(nginx, "Pulled", Status::Done), later);
        block.update(&news(postgres, "Pulling", Status::Working), later);
        assert_eq!(
            block.lines("pull", (24, 50), later),
            [
                "[+] pull 1/2",
                " ✔ Image docker.io/library/nginx-l... Pulled  2.0s",
                " ⠋ Image docker.io/library/postgre... Pulling 0.0s",
            ]
        );
    }
}
