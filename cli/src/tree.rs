//! The list of images as `docker images` shows it: with the space that they take, whether a
//! container uses them, and with `--tree` what is in them for each platform.

use crate::go::table::width;
use crate::go::units::human_size_with;
use crate::json::{Get, Json};
use crate::output::show;
use crate::platform::Platform;
use crate::reference::short_id;
use crate::style::{BLUE, BOLD, DEFAULT, FAINT, Style};
use crate::sys::{self, OUTPUT};

const SPACING: usize = 3;
const NO_NAME: &str = "<untagged>";

struct Row {
    names: Vec<String>,
    details: Details,
    children: Vec<Child>,
}

#[derive(Clone)]
struct Details {
    id: String,
    size: String,
    content: String,
    in_use: bool,
}

#[derive(Clone)]
struct Child {
    platform: String,
    available: bool,
    details: Details,
}

#[derive(Clone, Copy)]
struct Column {
    title: &'static str,
    width: usize,
    right: bool,
}

/// Returns how many rows there are.
pub fn print(images: &[&Json], expanded: bool, has_contents: bool) -> usize {
    let mut rows = Vec::new();
    for image in images {
        let mut names: Vec<String> =
            image.list("RepoTags").iter().filter_map(|name| Some(name.as_str()?.into())).collect();
        names.sort();
        let (details, children) = contents(image, expanded);
        if expanded || names.is_empty() {
            rows.push(Row { names, details, children });
            continue;
        }
        rows.extend(names.into_iter().map(|name| Row {
            names: vec![name],
            details: details.clone(),
            children: Vec::new(),
        }));
    }
    // Images without a name are at the end.
    rows.sort_by(|a, b| {
        (a.names.is_empty(), a.names.first()).cmp(&(b.names.is_empty(), b.names.first()))
    });
    let window = sys::window_size(OUTPUT).map_or(0, |size| usize::from(size.columns));
    show(&text(&rows, has_contents, window, Style::of(OUTPUT)));
    rows.len()
}

fn contents(image: &Json, expanded: bool) -> (Details, Vec<Child>) {
    let size = |bytes: i64| human_size_with(bytes as f64, 3);
    let mut in_use = image.int("Containers") > 0;
    let mut total = 0;
    let mut children = Vec::new();
    for manifest in image.list("Manifests") {
        let sizes = manifest.at("Size");
        total += sizes.int("Content");
        if manifest.text("Kind") != "image" {
            continue;
        }
        let data = manifest.at("ImageData");
        let is_used = !data.list("Containers").is_empty();
        in_use |= is_used;
        if expanded {
            let platform = data.at("Platform");
            children.push(Child {
                platform: Platform {
                    os: platform.text("os").into(),
                    architecture: platform.text("architecture").into(),
                    variant: platform.text("variant").into(),
                }
                .to_string(),
                available: manifest.flag("Available"),
                details: Details {
                    id: manifest.text("ID").into(),
                    size: size(sizes.int("Total")),
                    content: size(sizes.int("Content")),
                    in_use: is_used,
                },
            });
        }
    }
    let details = Details {
        id: image.text("Id").into(),
        size: size(image.int("Size")),
        content: size(total),
        in_use,
    };
    (details, children)
}

fn text(rows: &[Row], has_contents: bool, window: usize, style: Style) -> String {
    let mut out = String::new();
    let chip =
        style.paint(&["\x1b[38;5;0m", "\x1b[48;5;14m"], if style.is_on() { " U " } else { "U" });
    if window > 0 {
        let legend = format!("{} {chip} In Use", style.info_header());
        out += &" ".repeat(window.max(20).saturating_sub(plain_width(&legend)));
        out += &legend;
        out.push('\n');
    }
    let column = |title, width, right| Column { title, width, right };
    let mut columns = vec![
        column("IMAGE", 0, false),
        column("ID", 12, false),
        column("DISK USAGE", 10, true),
        column("CONTENT SIZE", 12, true),
        column("EXTRA", 5, false),
    ];
    if !has_contents {
        columns.remove(3);
    }
    fit(&mut columns, rows, window);
    let head: Vec<String> = columns
        .iter()
        .map(|column| cell(*column, column.title, |text| style.paint(&[DEFAULT, BOLD], text)))
        .collect();
    out += &(head.join(&" ".repeat(SPACING)) + "\n");
    let has_children = rows.iter().any(|row| !row.children.is_empty());
    let details = |details: &Details, codes: &[&str]| {
        let mut out = String::new();
        for column in &columns[1..] {
            out += &" ".repeat(SPACING);
            let value = match column.title {
                "ID" => short_id(&details.id),
                "DISK USAGE" => &details.size,
                "CONTENT SIZE" => &details.content,
                _ if details.in_use => &chip,
                // Where the letter would be, so that all lines have the same width.
                _ if rows.iter().any(|row| row.is_used()) => {
                    if style.is_on() {
                        "   "
                    } else {
                        " "
                    }
                }
                _ => "",
            };
            out += &match column.title {
                "EXTRA" => cell(*column, value, str::to_owned),
                _ => cell(*column, value, |text| style.paint(codes, text)),
            };
        }
        out + "\n"
    };
    for row in rows {
        out += &names(row, columns[0], style);
        out += &details(&row.details, &[DEFAULT]);
        for (index, child) in row.children.iter().enumerate() {
            let branch = if index + 1 < row.children.len() { "├─ " } else { "└─ " };
            let codes: &[&str] = if child.available { &[DEFAULT] } else { &[DEFAULT, FAINT] };
            let name = format!("{branch}{}", child.platform);
            out += &cell(columns[0], &name, |text| style.paint(codes, text));
            out += &details(&child.details, codes);
        }
        if has_children {
            out.push('\n');
        }
    }
    out
}

impl Row {
    fn is_used(&self) -> bool {
        self.details.in_use || self.children.iter().any(|child| child.details.in_use)
    }
}

/// The first column is as wide as the longest name. Columns that have no space are left out.
fn fit(columns: &mut Vec<Column>, rows: &[Row], window: usize) {
    let names = rows.iter().flat_map(|row| {
        let own = if row.names.is_empty() { NO_NAME.len() } else { 0 };
        let names = row.names.iter().map(String::len);
        let children = row.children.iter().map(|child| child.platform.len() + "└─ ".len());
        names.chain(children).chain([own])
    });
    let widest = names.max().unwrap_or(0).max(columns[0].title.len());
    if window == 0 {
        columns[0].width = widest;
        return;
    }
    let mut left = window.max(20);
    for index in 1..columns.len() {
        let needed = columns[index].width + SPACING;
        if left < needed + 12 {
            columns.truncate(index);
            break;
        }
        left -= needed;
    }
    columns[0].width = left.min(widest);
}

fn names(row: &Row, column: Column, style: Style) -> String {
    if row.names.is_empty() {
        return cell(column, NO_NAME, |text| style.paint(&[DEFAULT, FAINT], text));
    }
    let mut out = String::new();
    for (index, name) in row.names.iter().enumerate() {
        let is_last = index + 1 == row.names.len();
        let is_too_long = width(name) > column.width;
        out += &cell(column, name, |text| style.paint(&[BLUE, BOLD], text));
        if !is_last || is_too_long {
            out.push('\n');
        }
        if is_last && is_too_long {
            out += &" ".repeat(column.width);
        }
    }
    out
}

fn cell(column: Column, text: &str, paint: impl Fn(&str) -> String) -> String {
    let space = " ".repeat(column.width.saturating_sub(plain_width(text)));
    if column.right { space + &paint(text) } else { paint(text) + &space }
}

/// The width without the codes for colours.
fn plain_width(text: &str) -> usize {
    let mut plain = String::new();
    let mut rest = text;
    while let Some((before, code)) = rest.split_once('\x1b') {
        plain += before;
        rest = code.split_once('m').map_or("", |(_, rest)| rest);
    }
    width(&(plain + rest))
}
