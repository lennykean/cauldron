//! Warnings about Dockerfiles that work, but probably not as somebody expects. The rules, their
//! names and their words are BuildKit's.

use crate::error::Lines;
use crate::go::{parse_bool, quote};
use std::cell::RefCell;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rule {
    /// `# check=skip=...` names it like this.
    pub name: &'static str,
    pub description: &'static str,
    /// Its page in Docker's documentation. Empty if there is none.
    page: &'static str,
    /// It only counts if somebody asks for it.
    is_experimental: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Warning {
    pub rule: Rule,
    pub message: String,
    pub lines: Lines,
}

impl Warning {
    pub fn url(&self) -> String {
        match self.rule.page {
            "" => String::new(),
            page => format!("https://docs.docker.com/go/dockerfile/rule/{page}/"),
        }
    }
}

const fn rule(name: &'static str, page: &'static str, description: &'static str) -> Rule {
    Rule { name, description, page, is_experimental: false }
}

pub const STAGE_NAME_CASING: Rule =
    rule("StageNameCasing", "stage-name-casing", "Stage names should be lowercase");
pub const FROM_AS_CASING: Rule = rule(
    "FromAsCasing",
    "from-as-casing",
    "The 'as' keyword should match the case of the 'from' keyword",
);
pub const NO_EMPTY_CONTINUATION: Rule = rule(
    "NoEmptyContinuation",
    "no-empty-continuation",
    "Empty continuation lines will become errors in a future release",
);
pub const CONSISTENT_INSTRUCTION_CASING: Rule = rule(
    "ConsistentInstructionCasing",
    "consistent-instruction-casing",
    "All commands within the Dockerfile should use the same casing (either upper or lower)",
);
pub const DUPLICATE_STAGE_NAME: Rule =
    rule("DuplicateStageName", "duplicate-stage-name", "Stage names should be unique");
pub const RESERVED_STAGE_NAME: Rule = rule(
    "ReservedStageName",
    "reserved-stage-name",
    "Reserved words should not be used as stage names",
);
pub const JSON_ARGS_RECOMMENDED: Rule = rule(
    "JSONArgsRecommended",
    "json-args-recommended",
    "JSON arguments recommended for ENTRYPOINT/CMD to prevent unintended behavior related to OS \
     signals",
);
pub const MAINTAINER_DEPRECATED: Rule = rule(
    "MaintainerDeprecated",
    "maintainer-deprecated",
    "The MAINTAINER instruction is deprecated, use a label instead to define an image author",
);
pub const UNDEFINED_ARG_IN_FROM: Rule =
    rule("UndefinedArgInFrom", "undefined-arg-in-from", "FROM command must use declared ARGs");
pub const WORKDIR_RELATIVE_PATH: Rule = rule(
    "WorkdirRelativePath",
    "workdir-relative-path",
    "Relative workdir without an absolute workdir declared within the build can have unexpected \
     results if the base image changes",
);
pub const UNDEFINED_VAR: Rule =
    rule("UndefinedVar", "undefined-var", "Variables should be defined before their use");
pub const MULTIPLE_INSTRUCTIONS_DISALLOWED: Rule = rule(
    "MultipleInstructionsDisallowed",
    "multiple-instructions-disallowed",
    "Multiple instructions of the same type should not be used in the same stage",
);
pub const LEGACY_KEY_VALUE_FORMAT: Rule = rule(
    "LegacyKeyValueFormat",
    "legacy-key-value-format",
    "Legacy key/value format with whitespace separator should not be used",
);
pub const INVALID_BASE_IMAGE_PLATFORM: Rule = rule(
    "InvalidBaseImagePlatform",
    "",
    "Base image platform does not match expected target platform",
);
pub const REDUNDANT_TARGET_PLATFORM: Rule = rule(
    "RedundantTargetPlatform",
    "redundant-target-platform",
    "Setting platform to predefined $TARGETPLATFORM in FROM is redundant as this is the default \
     behavior",
);
pub const SECRETS_USED_IN_ARG_OR_ENV: Rule = rule(
    "SecretsUsedInArgOrEnv",
    "secrets-used-in-arg-or-env",
    "Sensitive data should not be used in the ARG or ENV commands",
);
pub const INVALID_DEFAULT_ARG_IN_FROM: Rule = rule(
    "InvalidDefaultArgInFrom",
    "invalid-default-arg-in-from",
    "Default value for global ARG results in an empty or invalid base image name",
);
pub const FROM_PLATFORM_FLAG_CONST_DISALLOWED: Rule = rule(
    "FromPlatformFlagConstDisallowed",
    "from-platform-flag-const-disallowed",
    "FROM --platform flag should not use a constant value",
);
pub const COPY_IGNORED_FILE: Rule = rule(
    "CopyIgnoredFile",
    "copy-ignored-file",
    "Attempting to Copy file that is excluded by .dockerignore",
);
pub const INVALID_DEFINITION_DESCRIPTION: Rule = Rule {
    is_experimental: true,
    ..rule(
        "InvalidDefinitionDescription",
        "invalid-definition-description",
        "Comment for build stage or argument should follow the format: `# <arg/stage name> \
         <description>`. If this is not intended to be a description comment, add an empty line \
         or comment between the instruction and the comment.",
    )
};
pub const EXPOSE_PROTO_CASING: Rule = rule(
    "ExposeProtoCasing",
    "expose-proto-casing",
    "Protocol in EXPOSE instruction should be lowercase",
);
pub const EXPOSE_INVALID_FORMAT: Rule = rule(
    "ExposeInvalidFormat",
    "expose-invalid-format",
    "IP address and host-port mapping should not be used in EXPOSE instruction. This will become \
     an error in a future release",
);

/// Nobody reads more of them.
const MOST_WARNINGS: usize = 1000;
/// Each instruction gets a copy of what `# check=` says. All rules together are shorter.
const LONGEST_CHECK: usize = 2000;

/// Which rules count, as `# check=skip=RuleA,RuleB;error=true` says.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Checks {
    skips_all: bool,
    skipped: Vec<String>,
    has_all_experimental: bool,
    experimental: Vec<String>,
    /// The build fails if there are warnings.
    are_errors: bool,
}

impl Checks {
    pub fn parse(text: &str) -> Result<Self, String> {
        let mut checks = Checks::default();
        if text.trim().is_empty() {
            return Ok(checks);
        }
        if text.len() > LONGEST_CHECK {
            return Err("there are too many".into());
        }
        let list = |value: &str| value.split(',').map(|name| name.trim().to_owned()).collect();
        for option in text.trim().splitn(3, ';') {
            let (name, value) = option
                .split_once('=')
                .ok_or_else(|| format!("invalid check option {}", quote(option)))?;
            match (name.trim(), value.trim()) {
                ("skip", "all") => checks.skips_all = true,
                ("skip", names) => checks.skipped = list(names),
                ("experimental", "all") => checks.has_all_experimental = true,
                ("experimental", names) => checks.experimental = list(names),
                ("error", value) => {
                    checks.are_errors = parse_bool(value)
                        .ok_or_else(|| format!("failed to parse check option {}", quote(option)))?;
                }
                (name, _) => return Err(format!("invalid check option {}", quote(name))),
            }
        }
        Ok(checks)
    }

    fn include(&self, rule: &Rule) -> bool {
        let is_in = |names: &[String]| names.iter().any(|name| name == rule.name);
        match rule.is_experimental {
            true => self.has_all_experimental || is_in(&self.experimental),
            false => !self.skips_all && !is_in(&self.skipped),
        }
    }

    /// With a comment such as `# check=skip=RuleA` right before an instruction.
    fn with(&self, comments: &[String]) -> Self {
        let more = comments.iter().find_map(|comment| {
            let (name, value) = comment.split_once('=')?;
            let value = value.trim().split(' ').next()?;
            name.trim().eq_ignore_ascii_case("check").then(|| Checks::parse(value).ok())?
        });
        let mut checks = self.clone();
        if let Some(more) = more {
            checks.skips_all |= more.skips_all;
            checks.skipped.extend(more.skipped);
            checks.has_all_experimental |= more.has_all_experimental;
            checks.experimental.extend(more.experimental);
        }
        checks
    }
}

/// Collects the warnings about one part of the file.
pub(crate) struct Linter<'a> {
    checks: Checks,
    found: &'a RefCell<Vec<Warning>>,
    lines: Lines,
}

impl<'a> Linter<'a> {
    pub fn new(checks: Checks, found: &'a RefCell<Vec<Warning>>) -> Self {
        Linter { checks, found, lines: Lines::default() }
    }

    /// For one instruction, with the comments before it.
    pub fn at(&self, lines: Lines, comments: &[String]) -> Self {
        Linter { checks: self.checks.with(comments), found: self.found, lines }
    }

    pub fn is_full(&self) -> bool {
        self.found.borrow().len() >= MOST_WARNINGS
    }

    pub fn warn(&self, rule: Rule, message: impl Into<String>) {
        if self.is_full() {
            return;
        }
        let warning = Warning { rule, message: message.into(), lines: self.lines };
        // A stage can look at the same line several times.
        if self.checks.include(&rule) && !self.found.borrow().contains(&warning) {
            self.found.borrow_mut().push(warning);
        }
    }

    /// An error if there are warnings, and the file wants them to be errors.
    pub fn finish(&self) -> Result<(), String> {
        let mut names: Vec<_> = self.found.borrow().iter().map(|found| found.rule.name).collect();
        names.sort_unstable();
        names.dedup();
        if !self.checks.are_errors || names.is_empty() {
            return Ok(());
        }
        Err(format!("lint violation found for rules: {}", names.join(", ")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_which_rules_count() {
        let checks = Checks::parse("skip=FromAsCasing, UndefinedVar;error=true").unwrap();
        assert!(checks.are_errors);
        assert!(!checks.include(&FROM_AS_CASING) && !checks.include(&UNDEFINED_VAR));
        assert!(checks.include(&STAGE_NAME_CASING));
        assert!(!checks.include(&INVALID_DEFINITION_DESCRIPTION));

        let more = checks.with(&["a comment".into(), "check=experimental=all;skip=all x".into()]);
        assert!(more.include(&INVALID_DEFINITION_DESCRIPTION));
        assert!(!more.include(&STAGE_NAME_CASING));
        assert_eq!(checks.with(&["check=nonsense".into()]), checks);

        assert_eq!(Checks::parse(""), Ok(Checks::default()));
        for bad in ["skip", "x=y", "error=maybe"] {
            assert!(Checks::parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn warnings_can_be_errors() {
        let found = RefCell::new(Vec::new());
        let linter = Linter::new(Checks::parse("error=true").unwrap(), &found);
        assert_eq!(linter.finish(), Ok(()));
        for _ in 0..2 {
            linter.at(Lines::one(3), &[]).warn(FROM_AS_CASING, "x");
        }
        assert_eq!(found.borrow().len(), 1);
        assert_eq!(found.borrow()[0].lines, Lines::one(3));
        let url = "https://docs.docker.com/go/dockerfile/rule/from-as-casing/";
        assert_eq!(found.borrow()[0].url(), url);
        let error = "lint violation found for rules: FromAsCasing";
        assert_eq!(linter.finish(), Err(error.into()));
    }
}
