//! Small files can describe very large projects. An editor checks the files of strangers as soon as
//! somebody opens them, and this happens in the engine. So none of them may need all of its memory,
//! its stack or its time.

use super::{Loaded, Request, load};
use crate::Severity;
use crate::files::{Files, Kind};
use futures::executor::block_on;
use futures::future::{FutureExt, LocalBoxFuture, ready};
use std::collections::BTreeMap;
use std::io;

struct InMemory(BTreeMap<String, String>);

impl Files for InMemory {
    fn read<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>> {
        let text = self.0.get(path).map(|text| text.clone().into_bytes());
        ready(text.ok_or(io::ErrorKind::NotFound.into())).boxed_local()
    }

    fn kind<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, Option<Kind>> {
        ready(self.0.contains_key(path).then_some(Kind::File)).boxed_local()
    }
}

const LARGE: &str = "the project is too large";

/// Reads a project from files with these names.
pub(super) fn read(files: &[(&str, &str)]) -> Loaded {
    let files = files.iter().map(|(name, text)| (format!("/p/{name}"), text.to_string()));
    block_on(load(&Request::new("/p"), &InMemory(files.collect())))
}

fn accept(files: &[(&str, &str)]) -> Loaded {
    let loaded = read(files);
    let problem = loaded.problems.last().map(|problem| start(&problem.message));
    assert!(loaded.is_good(), "{problem:?}");
    loaded
}

/// Reads a project that has too much of something. One of the problems has to say so.
fn refuse(files: &[(&str, &str)], reason: &str) {
    let loaded = read(files);
    let errors = loaded.problems.iter().filter(|problem| problem.severity == Severity::Error);
    let errors: Vec<_> = errors.map(|problem| start(&problem.message)).collect();
    assert!(!loaded.is_good() && errors.iter().any(|error| error.contains(reason)), "{errors:?}");
}

/// The texts in these tests are too long to print.
fn start(text: &str) -> String {
    text.chars().take(200).collect()
}

fn many(count: usize, line: impl Fn(usize) -> String) -> String {
    (0..count).map(|number| line(number) + "\n").collect()
}

/// A project with this many services, which are all like this.
fn services(count: usize, service: &str) -> String {
    format!("services:\n{}", many(count, |number| format!("  s{number}: {{ {service} }}")))
}

fn long(bytes: usize) -> String {
    "x".repeat(bytes)
}

#[test]
fn large_projects_are_no_problem() {
    let base = "services: { base: { image: x, environment: { A: 1, B: $B }, networks: [n] } }";
    let project = services(100, "extends: { file: base.yaml, service: base }, env_file: web.env");
    let project = project + "networks: { n: }\n";
    let variables = many(200, |number| format!("V{number}=value"));
    let files = [("compose.yaml", project.as_str()), ("base.yaml", base), ("web.env", &variables)];
    let loaded = accept(&files);
    let project = loaded.project.unwrap();
    let variables = &project.services["s7"].container.environment.0;
    assert_eq!((project.services.len(), variables.len()), (100, 202));

    // Telephones really need this.
    let ports = "ports: ['10000-20000:10000-20000/udp']";
    let files = [
        ("compose.yaml", services(1, &format!("image: x, {ports}"))),
        ("compose.override.yaml", services(1, ports)),
    ];
    let loaded = accept(&files.each_ref().map(|(name, text)| (*name, text.as_str())));
    assert_eq!(loaded.project.unwrap().services["s0"].workload.ports.len(), 10_001);
}

#[test]
fn variables_that_repeat_others() {
    // Each one is ten times as long as the one before.
    let growing = many(12, |number| match number {
        0 => "A0=0123456789".into(),
        _ => format!("A{number}={}", format!("$A{}", number - 1).repeat(10)),
    });
    refuse(&[("compose.yaml", &services(1, "image: x")), (".env", &growing)], LARGE);
    let project = services(1, "image: x, env_file: web.env");
    refuse(&[("compose.yaml", &project), ("web.env", &growing)], LARGE);
    let project = services(1, "image: x, label_file: labels");
    refuse(&[("compose.yaml", &project), ("labels", &growing)], LARGE);
}

#[test]
fn variables_in_many_places() {
    let variables = format!("LONG={}", long(1 << 20));
    let hooks = format!("image: x, environment: [LONG], pre_start: [{}]", "{}, ".repeat(300));
    for project in [
        services(300, "image: x, user: $LONG"),
        services(300, "image: x, environment: [LONG]"),
        services(300, "image: x, environment: { LONG: }"),
        services(300, "image: x, env_file: .env"),
        services(10_000, "image: x"),
        services(1, &hooks),
        services(1, "image: x")
            + "secrets:\n"
            + &many(300, |number| format!("  s{number}: {{ environment: LONG }}")),
    ] {
        refuse(&[("compose.yaml", &project), (".env", &variables)], LARGE);
    }
}

#[test]
fn defaults_in_defaults() {
    let nested = |count: usize| "${A:-".repeat(count) + "x" + &"}".repeat(count);
    let project = |count: usize| services(1, &format!("image: '{}'", nested(count)));
    accept(&[("compose.yaml", &project(40))]);
    refuse(&[("compose.yaml", &project(20_000))], "invalid interpolation format");
    let variable = format!("B={}", nested(20_000));
    let files = [("compose.yaml", services(1, "image: x")), (".env", variable)];
    refuse(&files.each_ref().map(|(name, text)| (*name, text.as_str())), "Invalid template");
}

#[test]
fn long_files_with_variables() {
    let texts = "${A:-x} ".repeat(20_000);
    let project = services(1, &format!("image: x, user: '{texts}'"));
    let variables = many(20_000, |number| format!("V{number}=$V{}", number / 2));
    accept(&[("compose.yaml", &project), (".env", &variables)]);
}

#[test]
fn aliases_that_repeat_values() {
    let project = format!("x-a: &a {}\nx-b: [{}]\n", long(64 << 10), "*a, ".repeat(60_000));
    refuse(&[("compose.yaml", &project)], "the file has too much text");

    // Every document is small enough for itself.
    let ten = |alias: &str| [alias; 10].join(", ");
    let document = format!(
        "x-a: &a [{}]\nx-b: &b [{}]\nx-c: &c [{}]\nx-d: &d [{}]\nx-e: [{}]\n---\n",
        ten("x"),
        ten("*a"),
        ten("*b"),
        ten("*c"),
        ["*d"; 8].join(", ")
    );
    refuse(&[("compose.yaml", &document.repeat(1000))], "the file has too many values");
}

#[test]
fn long_names() {
    // Every problem names them.
    let fields: Vec<_> = (0..20_000).map(|number| format!("a{number}: 1")).collect();
    let name = long(200 << 10);
    let project = format!("services:\n  ? {name}\n  : {{ {} }}\n", fields.join(", "));
    refuse(&[("compose.yaml", &project)], "a key cannot be longer than");
    let levels = (0..90).map(|number| format!("{}{}:\n", " ".repeat(number), long(900)));
    let reason = "the names around this value are too long";
    refuse(&[("compose.yaml", &levels.collect::<String>())], reason);
}

#[test]
fn many_problems() {
    let fields: Vec<_> = (0..3000).map(|number| format!("a{number}: $NONE{number}")).collect();
    let loaded = read(&[("compose.yaml", &services(1, &fields.join(", ")))]);
    let errors = loaded.problems.iter().filter(|problem| problem.severity == Severity::Error);
    assert_eq!((errors.count(), loaded.problems.len()), (1000, 2000));

    // The same warnings again and again do not hide others.
    let variables = many(100, |_| "A=$NONE".into());
    let project = services(30, "image: x, env_file: web.env") + "x-a: $OTHER\n";
    let loaded = accept(&[("compose.yaml", &project), ("web.env", &variables)]);
    assert_eq!(loaded.problems.len(), 101);
}

#[test]
fn services_that_extend_others() {
    let project = format!(
        "services:\n{}  s2000: {{ image: x }}\n",
        many(2000, |number| format!("  s{number}: {{ extends: s{} }}", number + 1))
    );
    refuse(&[("compose.yaml", &project)], "extend each other");
    let base = format!("  base: {{ image: x, user: {} }}\n", long(1 << 20));
    let project = services(300, "extends: base") + &base;
    refuse(&[("compose.yaml", &project)], LARGE);
    let project = services(300, "extends: { service: base, file: base.yaml }");
    let base = format!("services: {{ base: {{ image: x }} }}\nx-a: {}", long(1 << 20));
    refuse(&[("compose.yaml", &project), ("base.yaml", &base)], LARGE);
}

#[test]
fn files_that_include_others() {
    let read = |files: Vec<(String, String)>, reason: &str| {
        let files: Vec<_> = files.iter().map(|(name, text)| (&name[..], &text[..])).collect();
        refuse(&files, reason);
    };
    let mut files: Vec<_> = (0..1000)
        .map(|number| (format!("f{number}.yaml"), format!("include: [f{}.yaml]", number + 1)))
        .collect();
    files.push(("f1000.yaml".into(), services(1, "image: x")));
    files.push(("compose.yaml".into(), "include: [f0.yaml]".into()));
    read(files, "include each other");

    // Each one includes the next one twice, with other variables.
    let mut files = vec![("compose.yaml".to_string(), "include: [f0.yaml]".to_string())];
    for number in 0..30 {
        let entry =
            |env: &str| format!("{{ path: f{}.yaml, env_file: {number}{env} }}", number + 1);
        files.push((
            format!("f{number}.yaml"),
            format!("include: [{}, {}]", entry("a"), entry("b")),
        ));
        files.push((format!("{number}a"), format!("V{number}=a")));
        files.push((format!("{number}b"), format!("V{number}=b")));
    }
    files.push(("f30.yaml".into(), services(1, "image: x")));
    read(files, "includes too many");
}

#[test]
fn ranges_of_ports() {
    let ranges: Vec<_> = (0..600).map(|number| format!("1-{}", 65535 - number)).collect();
    let project = services(1, &format!("image: x, ports: [{}]", ranges.join(", ")));
    refuse(&[("compose.yaml", &project)], "too many ports");
}

#[test]
fn a_slow_project_stops_at_its_deadline() {
    use crate::room::{Deadline, TOO_SLOW};
    use std::cell::Cell;
    use std::rc::Rc;
    use std::time::Duration;
    use wci_api::Time;

    let project = services(200, "image: x, environment: { A: 1, B: 2 }");
    let files = InMemory(BTreeMap::from([("/p/compose.yaml".into(), project)]));

    // Without a tight deadline the project loads normally.
    let mut generous = Request::new("/p");
    generous.deadline = Some(Deadline::new(Duration::from_secs(60), || Time(0)));
    let loaded = block_on(load(&generous, &files));
    assert!(loaded.is_good(), "{:?}", loaded.problems);

    // With a clock that advances while synchronous parsing and checking run, loading stops early.
    let ticks = Rc::new(Cell::new(0u64));
    let clock = ticks.clone();
    let mut tight = Request::new("/p");
    tight.deadline = Some(Deadline::new(Duration::from_millis(5), move || {
        let now = clock.get();
        clock.set(now + 1_000_000);
        Time(now)
    }));
    let loaded = block_on(load(&tight, &files));
    assert!(!loaded.is_good());
    assert!(
        loaded.problems.iter().any(|problem| problem.message == TOO_SLOW),
        "{:?}",
        loaded.problems
    );
    assert!(ticks.get() < 50_000_000, "clock kept running past deadline: {}", ticks.get());
}
