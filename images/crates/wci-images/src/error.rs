use std::{fmt, io};

pub type Result<T, E = Error> = std::result::Result<T, E>;

#[derive(Debug)]
pub enum Error {
    /// A store does not exist.
    NotFound(String),
    /// The data is damaged or breaks its format's rules.
    Invalid(String),
    /// The data is fine, but this library cannot handle it.
    Unsupported(String),
    /// The host's [`Storage`](crate::Storage) failed.
    Storage(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::NotFound(what) => write!(f, "not found: {what}"),
            Error::Invalid(message) => write!(f, "invalid data: {message}"),
            Error::Unsupported(message) => write!(f, "not supported: {message}"),
            Error::Storage(message) => write!(f, "storage failed: {message}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<wci_files::file_system::Error> for Error {
    fn from(error: wci_files::file_system::Error) -> Self {
        Error::Storage(error.to_string())
    }
}

impl From<wci_tar::Error> for Error {
    fn from(error: wci_tar::Error) -> Self {
        match error {
            wci_tar::Error::Invalid(why) => Error::Invalid(why),
            wci_tar::Error::Unsupported(what) => Error::Unsupported(what),
        }
    }
}

impl From<wci_files::Damaged> for Error {
    fn from(wci_files::Damaged(why): wci_files::Damaged) -> Self {
        Error::Invalid(format!("the index {why}"))
    }
}

impl From<wci_files::OpenError> for Error {
    fn from(error: wci_files::OpenError) -> Self {
        match error {
            wci_files::OpenError::Storage(error) => error.into(),
            wci_files::OpenError::Damaged(why) => wci_files::Damaged(why).into(),
            wci_files::OpenError::OtherImage => {
                Error::Invalid("the container was created from another image".into())
            }
        }
    }
}

/// The decoder for zstd only knows these errors.
impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Error::Invalid(error.to_string())
    }
}
