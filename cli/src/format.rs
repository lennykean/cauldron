//! Lists as people want them: as a table, as JSON, or with a template from `--format`.

use crate::failure::{Failure, Result};
use crate::go::table;
use crate::go::template::{Functions, Options, Template, titles};
use crate::go::value::{Object, Value};
use std::cell::RefCell;

/// The titles of the columns, by the name of the field.
pub type Titles = &'static [(&'static str, &'static str)];

/// Prints rows in the format, which is `table ...`, `json` or a template.
pub fn print(format: &str, columns: Titles, rows: Vec<Object>) -> Result {
    crate::output::show(&text(format, columns, rows)?);
    Ok(())
}

pub fn text(format: &str, columns: Titles, rows: Vec<Object>) -> Result<String> {
    let template = parse(&source(format))?;
    let mut out = String::new();
    for row in rows {
        let row = Value::object(row);
        template.run(&row, Options::default(), &mut out).map_err(problem)?;
        out.push('\n');
    }
    if !format.starts_with("table") {
        return Ok(out);
    }
    let mut table = String::new();
    // Nobody hears of an error here: then the rows had it, too, or there are none.
    let options = Options { functions: Functions::Titles, ..Options::default() };
    let _ = template.run(&titles(columns), options, &mut table);
    Ok(table::align(&format!("{table}\n{out}"), 10, 3))
}

fn problem(message: String) -> Failure {
    Failure::new(format!("template parsing error: {message}"))
}

pub fn parse(source: &str) -> Result<Template> {
    Template::parse(source).map_err(problem)
}

/// The template in a format. Users can write `\t` and `\n` in it.
fn source(format: &str) -> String {
    match format {
        "table" => String::new(),
        "json" => "{{json .}}".into(),
        _ => {
            let source = format.strip_prefix("table").unwrap_or(format);
            source.trim_matches(' ').replace("\\t", "\t").replace("\\n", "\n")
        }
    }
}

/// The names of the fields that a template reads from this row. An error is about the template.
pub fn fields_read(template: &Template, row: Object) -> std::result::Result<Vec<String>, String> {
    let seen = RefCell::new(Vec::new());
    let options = Options { seen: Some(&seen), ..Options::default() };
    template.run(&Value::object(row), options, &mut String::new())?;
    Ok(seen.into_inner())
}

/// At most so many characters, the last one an ellipsis if some are missing.
pub fn ellipsis(text: &str, length: usize) -> String {
    let widths: Vec<usize> = text.chars().map(|c| table::char_width(c).max(1)).collect();
    if widths.iter().sum::<usize>() <= length {
        return text.into();
    }
    let mut used = 0;
    let kept = widths
        .iter()
        .take_while(|width| {
            used += **width;
            used < length
        })
        .count();
    text.chars().take(kept).collect::<String>() + "…"
}
