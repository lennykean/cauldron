//! How commands fail.

use std::fmt;

/// The end of a command that did not work.
#[derive(Debug, Default)]
pub struct Failure {
    /// For the standard error. Nothing is shown if it is empty.
    pub message: String,
    /// The program's exit code.
    pub code: i32,
    /// The status of the answer, if the engine refused something. Otherwise 0.
    pub status: u16,
    /// What the engine has noticed before that.
    pub warnings: Vec<String>,
}

pub type Result<T = ()> = std::result::Result<T, Failure>;

impl Failure {
    pub fn new(message: impl Into<String>) -> Failure {
        Failure::with_code(message, 1)
    }

    pub fn with_code(message: impl Into<String>, code: i32) -> Failure {
        Failure { message: message.into(), code, ..Failure::default() }
    }

    /// Only an exit code, for example that of a container.
    pub fn code(code: i32) -> Failure {
        Failure::with_code("", code)
    }

    pub fn is_not_found(&self) -> bool {
        self.status == 404
    }

    /// Several problems, one in each line. `Ok` if there are none.
    pub fn all(problems: Vec<Failure>) -> Result {
        if problems.is_empty() {
            return Ok(());
        }
        let messages: Vec<String> = problems.into_iter().map(|problem| problem.message).collect();
        Err(Failure::new(messages.join("\n")))
    }

    pub fn map_message(mut self, change: impl FnOnce(&str) -> String) -> Failure {
        self.message = change(&self.message);
        self
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Failure::new(message)
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Failure::new(message)
    }
}
