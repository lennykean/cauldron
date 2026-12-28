//! Programs that sign in themselves, and the file in which each of them keeps its login.
//!
//! It is only this file and not the whole folder. `~/.claude` also has settings with commands in
//! them, and a project that could write those would run something in all others.

#[derive(Debug, PartialEq, Eq)]
pub struct Program {
    pub id: &'static str,
    pub name: &'static str,
    /// In the home folder.
    pub file: &'static str,
    /// A file, and what has to be in it if it is missing: whoever has signed in has been welcomed.
    pub welcome: Option<(&'static str, &'static str)>,
}

pub const PROGRAMS: [Program; 3] = [
    Program {
        id: "claude",
        name: "Claude Code",
        file: ".claude/.credentials.json",
        // Without this, it wants to have the login again.
        welcome: Some((".claude.json", "{\"hasCompletedOnboarding\":true}\n")),
    },
    Program { id: "codex", name: "Codex", file: ".codex/auth.json", welcome: None },
    Program {
        id: "opencode",
        name: "OpenCode",
        file: ".local/share/opencode/auth.json",
        welcome: None,
    },
];

pub fn find(id: &str) -> Option<&'static Program> {
    PROGRAMS.iter().find(|program| program.id == id)
}
