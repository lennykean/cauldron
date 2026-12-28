//! Compares the plan of every Dockerfile in `cases` with what the real Docker has made of it. The
//! script `core/test/build/record.ts` has recorded that.

use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use wci_dockerfile::pattern::Patterns;
use wci_dockerfile::plan::{Options, Plan};
use wci_dockerfile::platform::Platform;
use wci_dockerfile::{Dockerfile, Planner, Result};

struct Case {
    name: String,
    options: Options,
    dockerfile: String,
}

fn read(path: &str) -> String {
    fs::read_to_string(format!("{}/tests/{path}", env!("CARGO_MANIFEST_DIR"))).unwrap()
}

fn recorded(name: &str) -> BTreeMap<String, Value> {
    serde_json::from_str(&read(&format!("recorded/{name}.json"))).unwrap()
}

fn cases(name: &str) -> Vec<Case> {
    let text = format!("\n{}", read(&format!("cases/{name}.txt")));
    let case = |part: &str| {
        let (head, dockerfile) = part.split_once('\n').unwrap();
        let mut words = head.split(' ');
        // The recording comes from there.
        let ours = Platform::parse("linux/arm64", &Platform::default()).unwrap();
        let name = words.next().unwrap().to_owned();
        let mut options = Options { build_platform: ours.clone(), ..Default::default() };
        while let Some(flag) = words.next() {
            let value = words.next().unwrap();
            let pair = || value.split_once('=').map(|(name, value)| (name.into(), value.into()));
            match flag {
                "--build-arg" => options.arguments.extend(pair()),
                "--label" => options.labels.extend(pair()),
                "--platform" => options.platform = Some(Platform::parse(value, &ours).unwrap()),
                "--target" => options.target = Some(value.into()),
                _ => panic!("{flag}"),
            }
        }
        // The empty line between two cases does not count.
        let dockerfile = format!("{}\n", dockerfile.strip_suffix('\n').unwrap_or(dockerfile));
        Case { name, options, dockerfile }
    };
    text.split("\n=== ").skip(1).map(case).collect()
}

fn plan(case: &Case, images: &BTreeMap<String, Value>) -> Result<Plan> {
    let dockerfile = Dockerfile::parse(&case.dockerfile)?;
    let mut planner = Planner::new(&dockerfile, &case.options)?;
    loop {
        let missing = planner.missing();
        if missing.is_empty() {
            return planner.finish(&Patterns::from_file("# comment\nignored*\n").unwrap());
        }
        for (index, image) in missing {
            let name = image.name.short_repository();
            let config = images.get(name).unwrap_or_else(|| panic!("there is no image {name}"));
            planner.provide(index, serde_json::from_value(config.clone()).unwrap(), name)?;
        }
    }
}

/// Without what only a finished image has.
fn without_layers(mut config: Value) -> Value {
    let fields = config.as_object_mut().unwrap();
    fields.remove("created");
    fields.remove("rootfs");
    // An empty list is `null` in Docker, and wci leaves it out.
    let steps = fields.remove("history").unwrap_or_default();
    let steps: Option<Vec<Value>> = serde_json::from_value(steps).unwrap();
    let mut steps = steps.unwrap_or_default();
    for step in &mut steps {
        step.as_object_mut().unwrap().remove("created");
    }
    fields.insert("history".into(), steps.into());
    config
}

#[test]
fn makes_the_same_images() {
    let recorded = recorded("good");
    let mut images = self::recorded("bases");
    let images_of_cases = recorded
        .iter()
        .map(|(name, result)| (format!("cauldron-build-{name}"), result["config"].clone()));
    images.extend(images_of_cases);
    let mut wrong = 0;
    for case in cases("good") {
        let Some(result) = recorded.get(&case.name) else { continue };
        let ours = match plan(&case, &images) {
            Ok(plan) => without_layers(serde_json::to_value(plan.image).unwrap()),
            Err(error) => json!({ "error": error.message }),
        };
        let theirs = without_layers(result["config"].clone());
        if ours != theirs {
            wrong += 1;
            println!("=== {}\n--- Docker\n{theirs:#}\n--- wci\n{ours:#}", case.name);
        }
    }
    assert_eq!(wrong, 0, "images are different");
}

#[test]
fn says_what_is_wrong() {
    let images = recorded("bases");
    let recorded = recorded("wrong");
    // Only somebody who has the files, or runs the program, can find these.
    let later = [
        "copy-missing",
        "copy-missing-from-stage",
        "copy-missing-of-several",
        "mount-secret-required",
        "program-fails",
        "program-missing",
        "program-unknown-user",
    ];
    // Here, Docker does not name the line or the mistake, prints a broken letter, or suggests any of
    // the instructions that are equally similar.
    let better = [
        "bad-directive",
        "copy-bad-mode-text",
        "copy-from-number",
        "copy-from-variable",
        "directive-twice",
        "unclosed-variable",
        "unknown-instruction",
    ];
    let mut wrong = 0;
    for case in cases("wrong") {
        let Some(result) = recorded.get(&case.name) else { continue };
        let ours = match plan(&case, &images) {
            Ok(_) if later.contains(&case.name.as_str()) => continue,
            Ok(_) => "it works".into(),
            Err(error) => {
                let excerpt = error.excerpt("Dockerfile", &case.dockerfile);
                format!("{excerpt}{}", error.message)
            }
        };
        let [excerpt, message] =
            ["excerpt", "message"].map(|name| result[name].as_str().unwrap_or_default());
        let theirs = format!("{excerpt}{message}");
        if ours != theirs && !better.contains(&case.name.as_str()) {
            wrong += 1;
            println!("=== {}\n--- Docker\n{theirs}\n--- wci\n{ours}", case.name);
        }
    }
    assert_eq!(wrong, 0, "messages are different");
}

#[test]
fn warns_about_the_same() {
    let images = recorded("bases");
    let recorded = recorded("warnings");
    let mut wrong = 0;
    for case in cases("warnings") {
        let Some(theirs) = recorded.get(&case.name) else { continue };
        let plan = plan(&case, &images).unwrap();
        let mut ours: Vec<Value> = plan
            .warnings
            .iter()
            .map(|warning| {
                json!({
                    "rule": warning.rule.name,
                    "detail": warning.message,
                    "url": warning.url(),
                    "lines": [[warning.lines.first, warning.lines.last]],
                })
            })
            .collect();
        let mut theirs = theirs.as_array().unwrap().clone();
        for list in [&mut ours, &mut theirs] {
            list.sort_by_key(ToString::to_string);
        }
        if ours != theirs {
            wrong += 1;
            println!("=== {}\n--- Docker\n{:#}", case.name, Value::from(theirs));
            println!("--- wci\n{:#}", Value::from(ours));
        }
    }
    assert_eq!(wrong, 0, "warnings are different");
}
