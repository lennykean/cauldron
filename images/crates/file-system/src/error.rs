use core::fmt;

/// An error number, with Linux's values, as a positive number.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Error(pub i32);

pub type Result<T> = core::result::Result<T, Error>;

/// Defines the constants and their names in one place.
macro_rules! errors {
    ($($(#[$comment:meta])* $name:ident = $number:literal $linux:literal,)*) => {
        impl Error {
            $($(#[$comment])* pub const $name: Error = Error($number);)*
        }

        /// Shows Linux's name, for example `ENOENT`.
        impl fmt::Debug for Error {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                match self.0 {
                    $($number => f.write_str($linux),)*
                    number => write!(f, "error {number}"),
                }
            }
        }
    };
}

errors! {
    NOT_PERMITTED = 1 "EPERM",
    NOT_FOUND = 2 "ENOENT",
    IO = 5 "EIO",
    OUT_OF_MEMORY = 12 "ENOMEM",
    BUSY = 16 "EBUSY",
    EXISTS = 17 "EEXIST",
    NOT_A_DIRECTORY = 20 "ENOTDIR",
    IS_A_DIRECTORY = 21 "EISDIR",
    INVALID = 22 "EINVAL",
    TOO_LARGE = 27 "EFBIG",
    NO_SPACE = 28 "ENOSPC",
    READ_ONLY = 30 "EROFS",
    TOO_SMALL = 34 "ERANGE",
    NAME_TOO_LONG = 36 "ENAMETOOLONG",
    NOT_EMPTY = 39 "ENOTEMPTY",
    TOO_MANY_LINKS = 40 "ELOOP",
    /// There is no extended attribute with this name.
    NO_DATA = 61 "ENODATA",
    NOT_SUPPORTED = 95 "EOPNOTSUPP",
    /// The node number does not exist.
    STALE = 116 "ESTALE",
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(self, f)
    }
}

impl core::error::Error for Error {}
