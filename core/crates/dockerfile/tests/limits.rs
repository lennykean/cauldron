//! Files from strangers that are small, but would take up all of the memory, or never end.

use wci_dockerfile::image::Image;
use wci_dockerfile::pattern::Patterns;
use wci_dockerfile::plan::{Options, Plan};
use wci_dockerfile::{Dockerfile, Error, Planner, change};

const TOO_LARGE: &str = "the Dockerfile is too large";

/// `base` is what every image has.
fn plan_on(base: &Image, text: &str) -> Result<Plan, Error> {
    let dockerfile = Dockerfile::parse(text)?;
    let options = Options::default();
    let mut planner = Planner::new(&dockerfile, &options)?;
    while let Some((index, image)) = planner.missing().pop() {
        let mut base = base.clone();
        base.set_platform(image.platform);
        planner.provide(index, base, "base")?;
    }
    planner.finish(&Patterns::default())
}

fn error(text: &str) -> String {
    let error = plan_on(&Image::default(), text).unwrap_err();
    assert!(error.lines.is_some() && error.message.len() < 200, "{error:?}");
    error.message
}

const MEGABYTE: usize = 1 << 20;

#[test]
fn variables_that_repeat_others() {
    let start = format!("FROM scratch\nENV A={}\n", "a".repeat(100_000));
    let twice = "ENV A=$A$A\n".repeat(40);
    assert_eq!(error(&format!("{start}{twice}")), TOO_LARGE);
    let often = "$A".repeat(1000);
    for instruction in [
        format!("ENV B={often}"),
        format!("LABEL b={often}"),
        format!("ARG B={often}"),
        format!("COPY <<b /\n{often}\nb"),
        format!("RUN --mount=target=/a,id={often} x"),
        // The value is long, or the replacement, or the pattern.
        "ENV B=${A//a/$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A$A}\n"
            .repeat(10),
        format!("ENV C=$A$A$A$A$A$A$A$A$A$A\nENV B=${{C#{}b}}", "?".repeat(100_000)),
    ] {
        assert_eq!(error(&format!("{start}{instruction}\n")), TOO_LARGE, "{:.40}", instruction);
    }
    let before = format!("ARG A={}\n{}FROM $A\n", "a".repeat(1000), "ARG A=$A$A\n".repeat(40));
    assert_eq!(error(&before), TOO_LARGE);
}

#[test]
fn instructions_in_instructions() {
    let message = "Chaining ONBUILD via `ONBUILD ONBUILD` isn't allowed";
    let deep = format!("{}RUN x", "ONBUILD ".repeat(200_000));
    assert!(error(&format!("FROM scratch\n{deep}")).ends_with(message));

    let mut base = Image::default();
    base.config.on_build = vec![deep];
    assert_eq!(plan_on(&base, "FROM a").unwrap_err().message, message);
}

#[test]
fn variables_in_variables() {
    for start in ["${A:-", "${A/a/", "\"${A:-"] {
        let text = format!("FROM scratch\nWORKDIR {}", start.repeat(200_000));
        let error = plan_on(&Image::default(), &text).unwrap_err().message;
        let is_right = error.ends_with("too many levels of ${...}");
        assert!(is_right, "{}", &error[error.len() - 100..]);
    }
    let deep = format!("{}x{}", "${A:-".repeat(30), "}".repeat(30));
    let plan = plan_on(&Image::default(), &format!("FROM scratch\nUSER {deep}")).unwrap();
    assert_eq!(plan.image.config.user, "x");
}

#[test]
fn steps_that_repeat_settings() {
    let long = "a".repeat(MEGABYTE);
    for settings in [
        format!("ENV A={long}"),
        format!("ARG A={long}"),
        format!("SHELL [\"{long}\"]"),
        format!("USER {long}"),
    ] {
        let text = format!("FROM scratch\n{settings}\n{}", "RUN a\n".repeat(5000));
        assert_eq!(error(&text), TOO_LARGE, "{settings:.10}");
    }
    let names = format!("ARG A={long}\nFROM scratch\nARG{}", " A".repeat(10_000));
    assert_eq!(error(&names), TOO_LARGE);
    let stage = format!("FROM scratch AS {long}\n{}", "COPY a b\n".repeat(5000));
    assert_eq!(error(&format!("FROM scratch\n{stage}")), TOO_LARGE);
}

#[test]
fn stages_that_repeat_others() {
    let long = "a".repeat(MEGABYTE);
    let mut text = format!("FROM scratch AS a0\nENV A={long}\n");
    for stage in 1..900 {
        text += &format!("FROM a{} AS a{stage}\n", stage - 1);
    }
    assert_eq!(error(&text), TOO_LARGE);

    let mut base = Image::default();
    base.config.on_build = vec![format!("LABEL a={long}"); 10];
    let error = |text: &str| plan_on(&base, text).unwrap_err().message;
    let text: String = (0..900).map(|stage| format!("FROM a\nCOPY --from={stage} a b\n")).collect();
    assert_eq!(error(&format!("FROM a\n{text}")), TOO_LARGE);

    let mut base = Image::default();
    base.config.env = (0..20_000).map(|number| format!("A{number}=")).collect();
    let error = |text: &str| plan_on(&base, text).unwrap_err().message;
    assert_eq!(error("FROM a"), "the base image has too many variables");
}

#[test]
fn many_ports() {
    for ports in [format!("EXPOSE{}", " 1-65535".repeat(10_000)), "EXPOSE 1-65535\n".repeat(5000)] {
        assert_eq!(error(&format!("FROM scratch\n{ports}")), TOO_LARGE);
    }
}

#[test]
fn here_documents_with_the_same_name() {
    let names = "<<a ".repeat(5000);
    let text = format!("{}{}\na", "a\n".repeat(4999), "x".repeat(MEGABYTE));
    let error = error(&format!("FROM scratch\nCOPY {names} /b\n{text}"));
    assert!(error.ends_with(TOO_LARGE), "{error}");
}

#[test]
fn many_instructions() {
    let many = "the Dockerfile has too many instructions";
    for instruction in ["ENV a=b\n", "ONBUILD RUN a\n", "COPY --exclude=a a b\n", "a\n"] {
        assert_eq!(error(&format!("FROM scratch\n{}", instruction.repeat(30_000))), many);
    }
    assert_eq!(error(&format!("FROM scratch\nENV{}", " a=b".repeat(30_000))), many);
    let changed = change(Default::default(), &["ENV a=b\n".repeat(30_000)]);
    assert_eq!(changed.unwrap_err().message, many);
    assert_eq!(error(&"FROM a\n".repeat(5000)), "the Dockerfile has too many stages");
    let large = format!("FROM a\n#{}", "a".repeat(5 * MEGABYTE));
    assert_eq!(Dockerfile::parse(&large).unwrap_err().message, TOO_LARGE);
}

#[test]
fn long_paths() {
    let long = "a/".repeat(100_000);
    for instruction in [
        format!("COPY {long} b"),
        format!("COPY b {long}"),
        format!("WORKDIR {long}"),
        format!("WORKDIR /{}", "a".repeat(200)) + &"\nWORKDIR a".repeat(5000),
        format!("RUN --mount=target={long} a"),
        format!("RUN --mount=target=/a,source={long} a"),
    ] {
        assert_eq!(error(&format!("FROM scratch\n{instruction}")), "file name too long");
    }
}

#[test]
fn unknown_variables() {
    // Each of them is compared with all others, to say which one it could be.
    let name = |kind, number| format!("{}{kind}{number:05}", "A".repeat(100));
    let known: String = (0..5000).map(|number| format!(" {}=", name("B", number))).collect();
    let unknown: String = (0..5000).map(|number| format!("${}", name("C", number))).collect();
    for text in [
        format!("FROM scratch\nENV{known}\nENV C={unknown}"),
        format!("ARG{known}\nFROM a{unknown}"),
        format!("ARG{known}\nFROM --platform={unknown} a"),
    ] {
        let _ = plan_on(&Image::default(), &text);
    }
}

#[test]
fn many_patterns() {
    let error = Patterns::from_file(&"a*b\n".repeat(20_000)).unwrap_err();
    assert_eq!(error, "there are too many patterns");
    assert!(Patterns::new(&["*a".repeat(200_000)]).is_err());
}

/// Larger than what people write, but nothing is wrong with it.
#[test]
fn large_files_are_no_problem() {
    let variables: String =
        (0..200).map(|number| format!("ENV NAME_{number}=the/value/of/a/variable\n")).collect();
    let steps = "ARG VERSION=1.2.3\nRUN echo $NAME_1 \\\n  && echo $NAME_2\nCOPY a b $NAME_3/\n";
    let mut text = String::from("FROM scratch AS stage0\n");
    for stage in 1..40 {
        text += &format!("FROM stage{} AS stage{stage}\n", stage - 1);
        text += if stage == 1 { &variables } else { "" };
        text += &steps.repeat(5);
        text += &format!("COPY <<EOF /file\n{}EOF\n", "a line with $NAME_4\n".repeat(200));
        text += "EXPOSE 8000-9000\n";
    }
    let plan = plan_on(&Image::default(), &text).unwrap();
    assert!(plan.steps.len() > 400 && plan.warnings.is_empty(), "{}", plan.warnings.len());
}
