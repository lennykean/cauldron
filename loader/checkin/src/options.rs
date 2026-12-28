//! What the tool should do. Options are passed as one string of `key=value`
//! pairs, so that the same interface works from Rust, Node and the browser.

/// Which functions get a check when they are entered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryChecks {
    None,
    /// Every function.
    All,
    /// Every function that calls something. Functions without calls cannot recurse.
    NonLeaf,
    /// Only what is needed to break every cycle in the call graph. Indirect
    /// calls that can be part of a cycle are checked at the call. The call graph
    /// of a dynamically loaded library is not complete, so those get `NonLeaf`.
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
    /// Byte 0 of the program's own memory, or `Kernel` if that is not possible.
    /// Address 0 is the null pointer, so compilers do not put anything there.
    Auto,
    /// At a fixed address in the program's own memory. The tool makes that memory
    /// shared, because the kernel has to set the flag while the program runs.
    Program { address: u32 },
    /// In the kernel's memory, which the module gets as a second memory. The
    /// program's own code cannot reach it. The kernel supplies the address as an
    /// immutable global, so that one memory holds the flags of all processes.
    Kernel,
    /// At address 0 of a second memory that belongs to this process alone. Only
    /// for comparison: Chrome allows about 124 memories in one page.
    Private,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Names {
    /// Keep the function names that the module has, if any.
    Keep,
    /// Name every function `f<index>`, so that Binaryen's lists can refer to them.
    Index,
    Strip,
}

/// The instruction that reads the flag.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlagRead {
    /// One byte, atomic. The browser must not move or drop the read, and V8 does
    /// not have to test the alignment of a single byte.
    AtomicByte,
    /// 32 bits, atomic. V8 tests the alignment every time.
    AtomicWord,
    /// 32 bits, not atomic. The browser may move it out of a loop. V8 does not
    /// do that today, but nothing guarantees it.
    Plain,
}

#[derive(Clone, Debug)]
pub struct Options {
    pub entry: EntryChecks,
    pub loops: LoopChecks,
    /// Small loops only look at the flag once every `stride` rounds. 0 is off.
    pub stride: u32,
    /// A loop is small if it has no calls, no inner loop and at most this many
    /// instructions. Compilers unroll small loops, so this must not be too low.
    pub stride_max_ops: u32,
    pub flag: FlagPlace,
    pub read: FlagRead,
    /// Tell the browser that the check is unlikely to succeed.
    pub hints: bool,
    /// Put the check in one shared function instead of repeating it everywhere.
    pub outline: bool,
    /// Make the program's memory shared, with this maximum if it has none.
    pub share: Option<u32>,
    /// Add what the kernel needs to run handlers and to save and restore state.
    pub state: bool,
    /// Bytes below the stack pointer that a handler must not touch. LLVM lets
    /// small functions without calls use 128 bytes there. 0 is for the test that
    /// shows the damage.
    pub red_zone: u32,
    /// Send `memory.grow` to the kernel.
    pub grow: bool,
    /// Imports (`module.name`, `*` at the end matches a prefix) that can save the
    /// stack. The tool then reports which functions can be on the stack.
    pub reach: Vec<String>,
    pub names: Names,
    /// Check the result as well. The browser does that anyway.
    pub validate: bool,
    /// Wrap the functions that `reach` finds in exception handlers. See idea.rs.
    pub idea_exceptions: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            entry: EntryChecks::All,
            loops: LoopChecks::All,
            stride: 0,
            stride_max_ops: 500,
            flag: FlagPlace::Auto,
            read: FlagRead::AtomicByte,
            hints: true,
            outline: false,
            share: None,
            state: true,
            red_zone: 128,
            grow: false,
            reach: Vec::new(),
            names: Names::Keep,
            validate: false,
            idea_exceptions: false,
        }
    }
}

impl Options {
    /// Parses `entry=all,loops=all,flag=kernel,...`. Lists use `;`.
    pub fn parse(text: &str) -> Result<Self, String> {
        let mut o = Options::default();
        for pair in text.split(',').map(str::trim).filter(|p| !p.is_empty()) {
            let (key, value) = pair
                .split_once('=')
                .ok_or_else(|| format!("expected key=value, got `{pair}`"))?;
            let number = || {
                value
                    .parse::<u32>()
                    .map_err(|_| format!("`{key}` needs a number, got `{value}`"))
            };
            let switch = || match value {
                "1" | "on" | "yes" | "true" => Ok(true),
                "0" | "off" | "no" | "false" => Ok(false),
                _ => Err(format!("`{key}` needs on or off, got `{value}`")),
            };
            match key {
                "entry" => {
                    o.entry = match value {
                        "none" => EntryChecks::None,
                        "all" => EntryChecks::All,
                        "nonleaf" => EntryChecks::NonLeaf,
                        "cycles" => EntryChecks::Cycles,
                        _ => return Err(format!("unknown entry placement `{value}`")),
                    }
                }
                "loops" => {
                    o.loops = match value {
                        "none" => LoopChecks::None,
                        "all" => LoopChecks::All,
                        _ => return Err(format!("unknown loop placement `{value}`")),
                    }
                }
                "stride" => {
                    o.stride = number()?;
                    if o.stride == 1 || (o.stride != 0 && !o.stride.is_power_of_two()) {
                        return Err("`stride` must be 0 or a power of two above 1".into());
                    }
                }
                "stride-max-ops" => o.stride_max_ops = number()?,
                "flag" => {
                    o.flag = match value {
                        "auto" => FlagPlace::Auto,
                        "kernel" => FlagPlace::Kernel,
                        "private" => FlagPlace::Private,
                        _ => match value.strip_prefix("program:").map(str::parse::<u32>) {
                            Some(Ok(address)) if address % 4 == 0 => {
                                FlagPlace::Program { address }
                            }
                            _ => return Err(format!("unknown flag place `{value}`")),
                        },
                    }
                }
                "read" => {
                    o.read = match value {
                        "byte" => FlagRead::AtomicByte,
                        "word" => FlagRead::AtomicWord,
                        "plain" => FlagRead::Plain,
                        _ => return Err(format!("unknown way to read the flag `{value}`")),
                    }
                }
                "hints" => o.hints = switch()?,
                "outline" => o.outline = switch()?,
                "share" => {
                    let pages = number()?;
                    o.share = (pages > 0).then_some(pages);
                }
                "state" => o.state = switch()?,
                "red-zone" => o.red_zone = number()?,
                "grow" => o.grow = switch()?,
                "reach" => {
                    o.reach = value
                        .split(';')
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .collect()
                }
                "names" => {
                    o.names = match value {
                        "keep" => Names::Keep,
                        "index" => Names::Index,
                        "strip" => Names::Strip,
                        _ => return Err(format!("unknown value for names: `{value}`")),
                    }
                }
                "validate" => o.validate = switch()?,
                "idea-exceptions" => o.idea_exceptions = switch()?,
                _ => return Err(format!("unknown option `{key}`")),
            }
        }
        Ok(o)
    }
}
