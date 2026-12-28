//! What is wrong with a project, and where.

use crate::path::Path;
use crate::value::Span;
use std::collections::HashSet;
use std::fmt;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Severity {
    Error,
    Warning,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Problem {
    pub severity: Severity,
    pub message: String,
    /// The words of Docker Compose, if it says more. For example, its messages have the name of the
    /// file in them, because there is no editor that shows it.
    full: Option<String>,
    /// The field that has the problem.
    pub field: Option<Path>,
    /// Where it is written.
    pub span: Option<Span>,
}

impl Problem {
    pub fn error(message: impl Into<String>) -> Problem {
        let (full, field, span) = Default::default();
        Problem { severity: Severity::Error, message: message.into(), full, field, span }
    }

    pub fn warning(message: impl Into<String>) -> Problem {
        Problem { severity: Severity::Warning, ..Problem::error(message) }
    }

    pub fn at(mut self, span: Span) -> Problem {
        if span.is_known() {
            self.span = Some(span);
        }
        self
    }

    pub fn field(mut self, field: &Path) -> Problem {
        self.field = Some(field.clone());
        self
    }

    pub fn in_full(mut self, text: impl Into<String>) -> Problem {
        self.full = Some(text.into());
        self
    }

    /// Changes the words, also those for a terminal.
    pub fn change_texts(&mut self, change: impl Fn(&str) -> String) {
        self.message = change(&self.message);
        self.full = self.full.as_deref().map(&change);
    }

    /// What a terminal shows, where nobody sees the file next to it.
    pub fn text(&self) -> &str {
        self.full.as_ref().unwrap_or(&self.message)
    }
}

/// Nobody reads more errors than this, or more warnings. A small file can have millions of them.
pub const MOST_PROBLEMS: usize = 1000;

/// Each problem once, and not more than [`MOST_PROBLEMS`] of each kind.
pub fn sort_out(problems: Vec<Problem>) -> Vec<Problem> {
    let mut known = HashSet::new();
    let mut kept = Vec::new();
    let (mut errors, mut warnings) = (0, 0);
    for problem in &problems {
        let count = match problem.severity {
            Severity::Error => &mut errors,
            Severity::Warning => &mut warnings,
        };
        if *count < MOST_PROBLEMS && known.insert(problem) {
            *count += 1;
            kept.push(problem.clone());
        }
    }
    kept
}

/// Why something did not work: at least one problem.
#[derive(Clone, Debug, PartialEq)]
pub struct Problems(pub Vec<Problem>);

impl Problems {
    /// An error if there are problems.
    pub fn check(problems: Vec<Problem>) -> Result<()> {
        if problems.is_empty() { Ok(()) } else { Err(Problems(problems)) }
    }

    /// Changes what a terminal shows of all of them.
    pub fn in_full(self, text: impl Fn(&str) -> String) -> Problems {
        let problems = self.0.into_iter().map(|problem| {
            let text = text(problem.text());
            problem.in_full(text)
        });
        Problems(problems.collect())
    }
}

impl From<Problem> for Problems {
    fn from(problem: Problem) -> Problems {
        Problems(vec![problem])
    }
}

/// An error without a place.
impl From<String> for Problems {
    fn from(message: String) -> Problems {
        Problem::error(message).into()
    }
}

impl From<&str> for Problems {
    fn from(message: &str) -> Problems {
        Problem::error(message).into()
    }
}

impl fmt::Display for Problems {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for (index, problem) in self.0.iter().enumerate() {
            if index > 0 {
                f.write_str("\n")?;
            }
            f.write_str(problem.text())?;
        }
        Ok(())
    }
}

pub type Result<T> = std::result::Result<T, Problems>;
