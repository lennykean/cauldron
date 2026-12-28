//! What the loader should do. Options are passed as one string of `key=value`
//! pairs, so that the same interface works from Rust, Node and the browser.

/// Which functions get a check when they are entered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryChecks {
    None,
    /// Every function.
    All,
    /// Every function that calls something. Functions without calls cannot recurse.
    NonLeaf,
    /// Only what is needed to break every cycle in the call graph.
    Cycles,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoopChecks {
    None,
    All,
}

/// Where the flag lives that the kernel sets when it wants control.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlagPlace {
    /// In a small memory that holds nothing but the flags of one container. The
    /// program's own code cannot reach it, so a hostile program cannot clear its
    /// flag. The kernel supplies the address as an immutable global.
    Flags,
    /// At a fixed address in the program's own memory, which becomes shared for
    /// that. Only for comparison.
    Program { address: u32 },
}

/// The instruction that reads the flag.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlagRead {
    /// One byte, atomic. The browser must not move or drop the read, and V8 does
    /// not have to test the alignment of a single byte.
    AtomicByte,
    /// 32 bits, atomic. V8 tests the alignment every time.
    AtomicWord,
    /// 32 bits, not atomic. The browser may move it out of a loop.
    Plain,
}

/// Who adds the code that saves the stack.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Saver {
    /// This library.
    Loader,
    /// Binaryen's Asyncify, in a later step. Only for comparison. The report then
    /// lists the functions that need it.
    Asyncify,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Names {
    /// Keep the function names that the module has, if any.
    Keep,
    /// Name every function `f<index>`, so that Binaryen's lists can refer to them.
    Index,
    Strip,
}

#[derive(Clone, Debug)]
pub struct Options {
    pub entry: EntryChecks,
    pub loops: LoopChecks,
    pub flag: FlagPlace,
    pub read: FlagRead,
    /// Tell the browser that the check is unlikely to succeed.
    pub hints: bool,
    /// Calls during which the stack can be saved (`module.name`, `*` at the end
    /// matches a prefix). `cauldron.checkin` stands for every check-in.
    pub saves: Vec<String>,
    pub saver: Saver,
    /// Bytes below the stack pointer that a handler must not touch. LLVM lets
    /// small functions without calls use 128 bytes there. 0 is for the test that
    /// shows the damage.
    pub red_zone: u32,
    /// Send `memory.grow` to the kernel.
    pub grow: bool,
    pub names: Names,
    /// Check the result as well. The browser does that anyway.
    pub validate: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            entry: EntryChecks::Cycles,
            loops: LoopChecks::All,
            flag: FlagPlace::Flags,
            read: FlagRead::AtomicByte,
            hints: true,
            saves: Vec::new(),
            saver: Saver::Loader,
            red_zone: 128,
            grow: false,
            names: Names::Keep,
            validate: false,
        }
    }
}

impl Options {
    /// Parses `entry=cycles,save=anywhere,...`. Lists use `;`.
    pub fn parse(text: &str) -> Result<Self, String> {
        let mut o = Options::default();
        for pair in text.split(',').map(str::trim).filter(|p| !p.is_empty()) {
            let (key, value) = pair
                .split_once('=')
                .ok_or_else(|| format!("expected key=value, got `{pair}`"))?;
            let number = |value: &str| {
                value.parse::<u32>().map_err(|_| format!("`{key}` needs a number, got `{value}`"))
            };
            let switch = || match value {
                "on" => Ok(true),
                "off" => Ok(false),
                _ => Err(format!("`{key}` needs on or off, got `{value}`")),
            };
            let unknown = || format!("unknown value for `{key}`: `{value}`");
            match key {
                "entry" => {
                    o.entry = match value {
                        "none" => EntryChecks::None,
                        "all" => EntryChecks::All,
                        "nonleaf" => EntryChecks::NonLeaf,
                        "cycles" => EntryChecks::Cycles,
                        _ => return Err(unknown()),
                    }
                }
                "loops" => {
                    o.loops = match value {
                        "none" => LoopChecks::None,
                        "all" => LoopChecks::All,
                        _ => return Err(unknown()),
                    }
                }
                "flag" => {
                    o.flag = match (value, value.strip_prefix("program:")) {
                        ("flags", _) => FlagPlace::Flags,
                        (_, Some(address)) => FlagPlace::Program { address: number(address)? },
                        _ => return Err(unknown()),
                    }
                }
                "read" => {
                    o.read = match value {
                        "byte" => FlagRead::AtomicByte,
                        "word" => FlagRead::AtomicWord,
                        "plain" => FlagRead::Plain,
                        _ => return Err(unknown()),
                    }
                }
                "hints" => o.hints = switch()?,
                // Short names for the usual cases, or a list of calls
                "save" => {
                    o.saves = match value {
                        "never" => vec![],
                        "fork" => vec!["wosix_1.fork".into()],
                        "calls" => vec!["wosix_1.*".into(), "wasi_snapshot_preview1.*".into()],
                        "anywhere" => {
                            vec!["wosix_1.*".into(), "wasi_snapshot_preview1.*".into(), "cauldron.checkin".into()]
                        }
                        list => list.split(';').map(String::from).collect(),
                    }
                }
                "saver" => {
                    o.saver = match value {
                        "loader" => Saver::Loader,
                        "asyncify" => Saver::Asyncify,
                        _ => return Err(unknown()),
                    }
                }
                "red-zone" => o.red_zone = number(value)?,
                "grow" => o.grow = switch()?,
                "names" => {
                    o.names = match value {
                        "keep" => Names::Keep,
                        "index" => Names::Index,
                        "strip" => Names::Strip,
                        _ => return Err(unknown()),
                    }
                }
                "validate" => o.validate = switch()?,
                _ => return Err(format!("unknown option `{key}`")),
            }
        }
        Ok(o)
    }
}
