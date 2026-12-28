//! What programs switch on or set in a terminal, as far as `avt` does not know it.

/// `avt` knows these, or they only count for a moment: synchronized output (2026).
const NOT_HERE: [u16; 7] = [1, 6, 7, 25, 1048, 2004, 2026];
const MOUSE: [u16; 8] = [9, 1000, 1002, 1003, 1005, 1006, 1015, 1016];
/// Nobody uses that many. A program could try to fill the memory.
const MOST: usize = 64;

#[derive(Default)]
pub struct Modes {
    /// `ESC [ ? 1000 h` and others, with the last change at the end. There are several for the
    /// mouse, and only the last one counts.
    switches: Vec<(u16, bool)>,
    /// Sequences that set something. Only the last one of each kind counts.
    settings: Vec<(String, String)>,
    pub is_alternate: bool,
    main: Keyboard,
    alternate: Keyboard,
}

/// How keys arrive, in the way of the terminal kitty. Each of the two screens has its own.
#[derive(Default)]
struct Keyboard {
    flags: u16,
    /// Programs put flags on top of others, and take them away when they end.
    stack: Vec<u16>,
}

impl Modes {
    pub fn switch(&mut self, mode: u16, is_on: bool) {
        self.switches.retain(|(other, _)| *other != mode);
        if !NOT_HERE.contains(&mode) && self.switches.len() < MOST {
            self.switches.push((mode, is_on));
        }
    }

    pub fn set(&mut self, name: &str, sequence: &str) {
        self.settings.retain(|(other, _)| other != name);
        if self.settings.len() < MOST {
            self.settings.push((name.into(), sequence.into()));
        }
    }

    /// `ESC [ ! p`. The mouse and the keyboard stay as they are, as in xterm.js.
    pub fn reset(&mut self) {
        self.switches.retain(|(mode, _)| MOUSE.contains(mode));
        self.settings.retain(|(name, _)| !["keypad", "cursor"].contains(&name.as_str()));
    }

    /// `ESC [ > 1 u` adds flags, `ESC [ < u` takes them away, and `ESC [ = 1 ; 1 u` changes them.
    pub fn change_keyboard(&mut self, kind: char, parameters: &str) {
        let Keyboard { flags, stack } =
            if self.is_alternate { &mut self.alternate } else { &mut self.main };
        let mut numbers = parameters.split(';').map(|number| number.parse().ok());
        let (first, second) = (numbers.next().flatten(), numbers.next().flatten());
        match kind {
            '>' if stack.len() < MOST => stack.push(first.unwrap_or(0)),
            '<' => stack.truncate(stack.len().saturating_sub(first.unwrap_or(1).into())),
            '=' => {
                let current = stack.last_mut().unwrap_or(flags);
                let change = first.unwrap_or(0);
                match second.unwrap_or(1) {
                    1 => *current = change,
                    2 => *current |= change,
                    3 => *current &= !change,
                    _ => {}
                }
            }
            _ => {}
        }
    }

    pub fn write(&self, text: &mut String) {
        for (mode, is_on) in &self.switches {
            *text += &format!("\x1b[?{mode}{}", if *is_on { 'h' } else { 'l' });
        }
        text.extend(self.settings.iter().map(|(_, sequence)| sequence.as_str()));
    }

    pub fn write_keyboard(&self, text: &mut String, is_alternate: bool) {
        let keyboard = if is_alternate { &self.alternate } else { &self.main };
        if keyboard.flags != 0 {
            *text += &format!("\x1b[={};1u", keyboard.flags);
        }
        for flags in &keyboard.stack {
            *text += &format!("\x1b[>{flags}u");
        }
    }
}
