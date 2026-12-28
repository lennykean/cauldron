//! The situations come from the tests of Docker Compose, `reconcile_test.go`.

use super::*;
use crate::files::{Files, Kind};
use crate::load::{Request, load};
use futures::executor::block_on;
use futures::future::{FutureExt, LocalBoxFuture};
use std::io;
use std::rc::Rc;
use wci_api::containers::{ContainerSummary, MountPoint, SummaryNetworks};
use wci_api::networks::EndpointSettings;

struct OneFile(String);

impl Files for OneFile {
    fn read<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>> {
        let is_it = path == "/p/compose.yaml";
        let result = is_it.then(|| self.0.clone().into_bytes());
        async move { result.ok_or(io::ErrorKind::NotFound.into()) }.boxed_local()
    }

    fn kind<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, Option<Kind>> {
        let is_it = path == "/p/compose.yaml";
        async move { is_it.then_some(Kind::File) }.boxed_local()
    }
}

fn project(yaml: &str) -> Project {
    let loaded = block_on(load(&Request::new("/p"), &OneFile(yaml.into())));
    assert!(loaded.is_good(), "{:?}", loaded.problems);
    loaded.project.unwrap()
}

/// The services that get no network, so that plans only show what a test is about.
const ALONE: &str = "image: a, network_mode: none";

/// The state after an `up` that has gone well.
fn after_up(project: &Project) -> State {
    let mut state = State::default();
    for (key, network) in &project.networks {
        state.networks.insert(
            key.clone(),
            Existing {
                id: format!("id-of-{key}"),
                name: network.name.clone(),
                hash: network.hash(),
                project: project.name.clone(),
            },
        );
    }
    for (key, volume) in &project.volumes {
        state.volumes.insert(
            key.clone(),
            Existing {
                id: String::new(),
                name: volume.name.clone(),
                hash: volume.hash(),
                project: project.name.clone(),
            },
        );
    }
    for name in project.in_order() {
        let mut containers = Vec::new();
        for number in 1..=project.services[name].count() as u32 {
            containers.push(Rc::new(container(project, &state, name, number)));
        }
        state.containers.insert(name.into(), containers);
    }
    state
}

fn container(project: &Project, state: &State, name: &str, number: u32) -> ContainerSummary {
    let mut service = project.services[name].clone();
    share::resolve(&mut service, &state.containers).unwrap();
    let mut container = ContainerSummary {
        id: format!("{name}{number}-0123456789ab"),
        names: vec![format!("/{}", project.container_name(name, &service, number))],
        state: ContainerState::Running,
        labels: labels::of_service(project, name, false),
        ..ContainerSummary::default()
    };
    container.labels.insert(labels::NUMBER.into(), number.to_string());
    container.labels.insert(labels::HASH.into(), service.hash());
    let networks = service.container.networks.keys().map(|key| {
        let existing = &state.networks[key];
        let endpoint =
            EndpointSettings { network_id: existing.id.clone(), ..EndpointSettings::default() };
        (existing.name.clone(), endpoint)
    });
    container.network_settings = SummaryNetworks { networks: networks.collect() };
    let volumes = service.container.volumes.iter().filter(|volume| volume.kind == "volume");
    let mounts = volumes.map(|volume| MountPoint {
        kind: "volume".into(),
        name: state.volumes.get(&volume.source).map(|it| it.name.clone()).unwrap_or_default(),
        destination: volume.target.clone(),
        ..MountPoint::default()
    });
    container.mounts = mounts.collect();
    container
}

fn change(state: &mut State, name: &str, change: impl Fn(&mut ContainerSummary)) {
    for container in state.containers.get_mut(name).unwrap() {
        change(Rc::make_mut(container));
    }
}

fn up() -> Options {
    Options { creates: true, starts: true, keeps_volumes: true, ..Options::default() }
}

fn show(project: &Project, state: &State, options: &Options) -> Vec<String> {
    let plan = plan(project, &ServiceLabels::new(), state, options).unwrap();
    assert_eq!(plan.warnings, Vec::<String>::new());
    lines(&plan)
}

/// `2 after 1: start p-web-1`, for example. A `?` says that the plan goes on if it fails.
fn lines(plan: &Plan) -> Vec<String> {
    fn target(plan: &Plan, target: &Target) -> String {
        match target {
            Target::Existing(container) => container.name(),
            Target::Created(id) => match &plan.steps[*id].action {
                Action::CreateContainer { service, number, .. } => format!("{service} {number}"),
                other => panic!("{other:?} creates no container"),
            },
        }
    }
    let line = |(id, step): (usize, &Step)| {
        let what = match &step.action {
            Action::Pull { need } => format!("pull {}", need.image),
            Action::Build { services } => {
                format!("build {}", services.iter().cloned().collect::<Vec<_>>().join(" and "))
            }
            Action::CreateNetwork { key } => format!("create network {key}"),
            Action::RemoveNetwork { name } => format!("remove network {name}"),
            Action::Disconnect { container, network } => {
                format!("disconnect {} from {network}", container.name())
            }
            Action::Connect { container, network } => {
                format!("connect {} to {network}", container.name())
            }
            Action::CreateVolume { key } => format!("create volume {key}"),
            Action::RemoveVolume { name } => format!("remove volume {name}"),
            Action::CreateContainer { name, inherits: None, .. } => format!("create {name}"),
            Action::CreateContainer { name, inherits: Some(old), .. } => {
                format!("create {name} like {}", old.name())
            }
            Action::CreateHook { service, index } => format!("create hook {index} of {service}"),
            Action::Start { target: it, .. } => format!("start {}", target(plan, it)),
            Action::Stop { container } => format!("stop {}", container.name()),
            Action::Remove { container, .. } => format!("remove {}", container.name()),
            Action::Rename { name, .. } => format!("rename to {name}"),
            Action::Wait { service, condition } => format!("wait for {service}: {condition}"),
            Action::PreStart { service } => format!("run hooks before {service}"),
            Action::PostStart { target: it, .. } => format!("run hooks in {}", target(plan, it)),
            Action::PreStop { container, .. } => format!("run last hooks in {}", container.name()),
        };
        let after: Vec<String> = step.after.iter().map(|id| (id + 1).to_string()).collect();
        let after =
            if after.is_empty() { String::new() } else { format!(" after {}", after.join(",")) };
        let optional = if step.is_optional { "?" } else { "" };
        format!("{}{after}: {what}{optional}", id + 1)
    };
    plan.steps.iter().enumerate().map(line).collect()
}

#[test]
fn creates_a_new_project() {
    let project = project(
        "{services: {
            web: {image: a, volumes: ['data:/data'], depends_on: {
                db: {condition: service_healthy},
                once: {condition: service_completed_successfully, required: false}}},
            db: {image: a},
            once: {image: a, network_mode: none}},
          volumes: {data: {}}}",
    );
    let state = State::default();
    assert_eq!(
        show(&project, &state, &up()),
        [
            "1: create network default",
            "2: create volume data",
            "3 after 1: create p-db-1",
            "4: create p-once-1",
            "5 after 1,2,3,4: create p-web-1",
            "6 after 3: start db 1",
            "7 after 4: start once 1",
            "8 after 6: wait for db: service_healthy",
            "9 after 7: wait for once: service_completed_successfully?",
            "10 after 8,9,5: start web 1",
        ]
    );
    let only_creates = Options { starts: false, ..up() };
    assert_eq!(show(&project, &state, &only_creates).len(), 5);
}

#[test]
fn waits_only_for_its_own_images() {
    let project = project(
        "{services: {
            web: {image: a, network_mode: none, depends_on: [db]},
            db: {image: b, network_mode: none, pre_start: [{image: c, command: x}]},
            other: {build: ., network_mode: none}}}",
    );
    let need = |service, image| Need::new(&project, service, image, "");
    let later = Later {
        downloads: vec![need("db", "b"), need("db", "c")],
        builds: vec![["other".to_string()].into()],
    };
    let options = Options { later, ..up() };
    let state = State::default();
    assert_eq!(
        show(&project, &state, &options),
        [
            "1: pull b",
            "2: pull c",
            "3: build other",
            "4 after 1,2: create p-db-1",
            "5 after 4,1,2: create hook 0 of db",
            "6 after 3: create p-other-1",
            "7 after 4: create p-web-1",
            "8 after 4,5: run hooks before db",
            "9 after 8: start db 1",
            "10 after 6: start other 1",
            "11 after 9,7: start web 1",
        ]
    );
}

#[test]
fn leaves_everything_that_fits() {
    let project = project(
        "{services: {web: {image: a, volumes: ['data:/data'], scale: 2}}, volumes: {data: {}}}",
    );
    let mut state = after_up(&project);
    assert_eq!(show(&project, &state, &up()), [""; 0]);

    change(&mut state, "web", |container| container.state = ContainerState::Exited);
    assert_eq!(
        show(&project, &state, &up()),
        ["1: start p-web-1", "2 after 1: start p-web-2"],
        "one after the other"
    );
}

#[test]
fn replaces_a_container_that_has_changed() {
    let project = project(&format!("services: {{web: {{{ALONE}}}}}"));
    let mut state = after_up(&project);
    let expected = [
        "1: create web1-0123456_p-web-1 like p-web-1",
        "2 after 1: stop p-web-1",
        "3 after 2,1: remove p-web-1",
        "4 after 3: rename to p-web-1",
        "5 after 4: start web 1",
    ];
    let all = Options { replace: Replace::All, ..up() };
    assert_eq!(show(&project, &state, &all), expected);

    change(&mut state, "web", |it| drop(it.labels.insert(labels::HASH.into(), "old".into())));
    assert_eq!(show(&project, &state, &up()), expected);

    let nothing = Options { replace: Replace::Nothing, ..up() };
    assert_eq!(show(&project, &state, &nothing), [""; 0]);
    let others = Options { services: vec!["db".into()], replace_others: Replace::Nothing, ..up() };
    assert_eq!(show(&project, &state, &others), [""; 0]);
}

#[test]
fn changes_the_number_of_containers() {
    let with_count =
        |count: u32| project(&format!("services: {{web: {{{ALONE}, scale: {count}}}}}"));
    let state = after_up(&with_count(2));
    assert_eq!(
        show(&with_count(4), &state, &up()),
        [
            "1: create p-web-3",
            "2: create p-web-4",
            "3 after 1: start web 3",
            "4 after 3,2: start web 4",
        ]
    );
    assert_eq!(
        show(&with_count(0), &state, &up()),
        [
            "1: stop p-web-1",
            "2 after 1: remove p-web-1",
            "3: stop p-web-2",
            "4 after 3: remove p-web-2"
        ]
    );

    // Those that fit stay.
    let mut state = after_up(&with_count(3));
    let first = &mut state.containers.get_mut("web").unwrap()[0];
    Rc::make_mut(first).labels.insert(labels::HASH.into(), "old".into());
    assert_eq!(
        show(&with_count(2), &state, &up()),
        ["1: stop p-web-1", "2 after 1: remove p-web-1"]
    );
}

/// This is about the memory of the browser, not about the number of containers in Docker.
#[test]
fn refuses_too_many_containers() {
    for many in ["scale: 10000000000", "deploy: { replicas: 10000000000 }"] {
        let project = project(&format!("services: {{ a: {{ {ALONE}, {many} }} }}"));
        let error = plan(&project, &ServiceLabels::new(), &State::default(), &up()).unwrap_err();
        assert!(error.message.contains("too many"), "{}", error.message);
    }
}

#[test]
fn replaces_a_network_that_has_changed() {
    let with_network = |network: &str| {
        project(&format!(
            "{{services: {{
                web: {{image: a, networks: [front]}},
                db: {{image: a, networks: [front]}}}},
              networks: {{front: {network}}}}}"
        ))
    };
    let state = after_up(&with_network("{}"));
    assert_eq!(
        show(&with_network("{internal: true}"), &state, &up()),
        [
            "1: stop p-db-1",
            "2 after 1: disconnect p-db-1 from p_front",
            "3: stop p-web-1",
            "4 after 3: disconnect p-web-1 from p_front",
            "5 after 2,4: remove network p_front",
            "6 after 5: create network front",
            "7 after 6: connect p-db-1 to p_front",
            "8 after 6: connect p-web-1 to p_front",
            "9 after 7: start p-db-1",
            "10 after 8: start p-web-1",
        ]
    );
    assert_eq!(
        show(&with_network("{name: other}"), &state, &up())[4..8],
        [
            "5 after 2,4: remove network p_front?",
            "6: create network front",
            "7 after 6,2: connect p-db-1 to other",
            "8 after 6,4: connect p-web-1 to other",
        ]
    );
}

#[test]
fn replaces_a_volume_only_if_somebody_agrees() {
    let with_volume = |volume: &str| {
        project(&format!(
            "{{services: {{
                owner: {{{ALONE}, volumes: ['data:/data']}},
                user: {{{ALONE}, volumes_from: [owner]}}}},
              volumes: {{data: {volume}}}}}"
        ))
    };
    let state = after_up(&with_volume("{}"));
    let changed = with_volume("{labels: {a: b}}");
    assert_eq!(outdated_volumes(&changed, &state), ["data"]);
    assert_eq!(show(&changed, &state, &up()), [""; 0]);
    let agreed = Options { replaced_volumes: BTreeSet::from(["data".into()]), ..up() };
    assert_eq!(
        show(&changed, &state, &agreed),
        [
            "1: stop p-owner-1",
            "2 after 1: remove p-owner-1",
            "3: stop p-user-1",
            "4 after 3: remove p-user-1",
            "5 after 2,4: remove volume p_data",
            "6 after 5: create volume data",
            "7 after 6: create p-owner-1",
            "8 after 7: create p-user-1",
            "9 after 7: start owner 1",
            "10 after 9,8: start user 1",
        ]
    );

    // Under a new name, the old volume keeps its data.
    let renamed = with_volume("{name: other}");
    assert_eq!(outdated_volumes(&renamed, &state), [""; 0]);
    let plan = show(&renamed, &state, &up());
    assert_eq!(
        plan[..2],
        ["1: create volume data", "2 after 1: create owner1-01234_p-owner-1 like p-owner-1"]
    );
    assert!(!plan.iter().any(|step| step.contains("remove volume")), "{plan:?}");
}

/// Docker does not connect a container that it is removing.
#[test]
fn removes_containers_after_their_networks_have_changed() {
    let changed = |label: &str, count: u32| {
        project(&format!(
            "{{services: {{web: {{image: a, networks: [net], volumes: ['data:/data'], scale: {count}}}}},
              networks: {{net: {{labels: {{a: {label}}}}}}},
              volumes: {{data: {{labels: {{a: {label}}}}}}}}}"
        ))
    };
    let state = after_up(&changed("old", 1));
    let options = Options { replaced_volumes: BTreeSet::from(["data".into()]), ..up() };
    assert_eq!(
        show(&changed("new", 1), &state, &options)[..8],
        [
            "1: stop p-web-1",
            "2 after 1: disconnect p-web-1 from p_net",
            "3 after 2: remove network p_net",
            "4 after 3: create network net",
            "5 after 4: connect p-web-1 to p_net",
            "6 after 1,5: remove p-web-1",
            "7 after 6: remove volume p_data",
            "8 after 7: create volume data",
        ]
    );
    let fewer = show(&changed("new", 0), &state, &up());
    assert_eq!(fewer.last().unwrap(), "6 after 1,5: remove p-web-1");
}

#[test]
fn removes_orphans_only_if_asked() {
    let project = project(&format!("services: {{web: {{{ALONE}}}}}"));
    let mut state = after_up(&project);
    let mut old = container(&project, &state, "web", 1);
    old.id = "old".into();
    old.names = vec!["/p-old-1".into()];
    state.orphans.push(Rc::new(old));
    assert_eq!(show(&project, &state, &up()), [""; 0]);
    let options = Options { removes_orphans: true, ..up() };
    assert_eq!(show(&project, &state, &options), ["1: stop p-old-1", "2 after 1: remove p-old-1"]);
}

#[test]
fn restarts_who_depends_on_a_replaced_container() {
    let with_dependency = |settings: &str| {
        project(&format!("services: {{db: {{{ALONE}}}, web: {{image: a, {settings}}}}}"))
    };
    let plan = |settings: &str| {
        let project = with_dependency(settings);
        let mut state = after_up(&project);
        change(&mut state, "db", |it| drop(it.labels.insert(labels::HASH.into(), "old".into())));
        show(&project, &state, &up())
    };
    let alone = "network_mode: none, depends_on";
    assert_eq!(
        plan(&format!("{alone}: {{db: {{condition: service_started, restart: true}}}}")),
        [
            "1: stop p-web-1",
            "2 after 1: create db1-01234567_p-db-1 like p-db-1",
            "3 after 2: stop p-db-1",
            "4 after 3,2: remove p-db-1",
            "5 after 4: rename to p-db-1",
            "6 after 5: start db 1",
            "7 after 6,1: start p-web-1",
        ]
    );
    assert_eq!(plan(&format!("{alone}: [db]")).len(), 5, "without restart, nothing happens to it");
    // It is inside a container that goes away.
    let shares = plan("network_mode: 'service:db'");
    assert!(
        shares.contains(&"6 after 5: create web1-0123456_p-web-1 like p-web-1".into()),
        "{shares:?}"
    );
}

#[test]
fn prepares_hooks_as_long_as_nothing_runs() {
    let project = project(&format!(
        "services: {{web: {{{ALONE}, scale: 2, pre_start: [{{command: a}}, {{command: b}}],
                           post_start: [{{command: c}}], pre_stop: [{{command: d}}]}}}}"
    ));
    assert_eq!(
        show(&project, &State::default(), &up()),
        [
            "1: create p-web-1",
            "2: create p-web-2",
            "3 after 1,2: create hook 0 of web",
            "4 after 1,2: create hook 1 of web",
            "5 after 1,3,4: run hooks before web",
            "6 after 5: start web 1",
            "7 after 6: run hooks in web 1",
            "8 after 7,2: start web 2",
            "9 after 8: run hooks in web 2",
        ]
    );

    let mut state = after_up(&project);
    let last = &mut state.containers.get_mut("web").unwrap()[1];
    Rc::make_mut(last).labels.insert(labels::HASH.into(), "old".into());
    assert_eq!(
        show(&project, &state, &up()),
        [
            "1: run last hooks in p-web-2",
            "2 after 1: create web2-0123456_p-web-2 like p-web-2",
            "3 after 2: stop p-web-2",
            "4 after 3,2: remove p-web-2",
            "5 after 4: rename to p-web-2",
            "6 after 5: start web 2",
            "7 after 6: run hooks in web 2",
        ]
    );
}

#[test]
fn leaves_what_others_use() {
    let with_label = |label: &str| {
        let mut project = project(&format!(
            "{{services: {{
                web: {{image: a, networks: [front], volumes: ['data:/data']}},
                db: {{image: a, networks: [front], volumes: ['data:/data']}}}},
              networks: {{front: {{labels: {{a: {label}}}}}}},
              volumes: {{data: {{labels: {{a: {label}}}}}}}}}"
        ));
        if label == "new" {
            project.select(&["web".into()], crate::project::Follow::Dependencies).unwrap();
        }
        project
    };
    let state = after_up(&with_label("old"));
    let changed = with_label("new");
    assert_eq!(outdated_volumes(&changed, &state), [""; 0]);
    let plan = plan(&changed, &ServiceLabels::new(), &state, &up()).unwrap();
    assert_eq!(lines(&plan), [""; 0]);
    assert_eq!(
        plan.warnings,
        [
            "network \"p_front\" config has changed but it is still used by db, outside the current \
             service selection: not recreated. Run the command on the whole project to apply the \
             change",
            "volume \"p_data\" config has changed but it is still used by db, outside the current \
             service selection: not recreated. Run the command on the whole project to apply the \
             change",
        ]
    );
}

#[test]
fn starts_only_what_is_there() {
    let project = project(&format!(
        "services: {{web: {{{ALONE}, depends_on: [db]}}, db: {{{ALONE}}}, new: {{{ALONE}}}}}"
    ));
    let mut state = after_up(&project);
    state.containers.insert("new".into(), Vec::new());
    change(&mut state, "web", |container| container.state = ContainerState::Exited);
    change(&mut state, "db", |container| container.state = ContainerState::Exited);
    let options = Options { starts: true, ..Options::default() };
    assert_eq!(show(&project, &state, &options), ["1: start p-db-1", "2 after 1: start p-web-1"]);

    let error = plan(&project, &ServiceLabels::new(), &State::default(), &options).unwrap_err();
    assert_eq!(error.message, "service \"db\" has no container to start");
}

#[test]
fn some_services_only_start_when_somebody_wants_them() {
    let mut project = project(&format!(
        "services: {{web: {{{ALONE}, depends_on: [mail]}}, mail: {{{ALONE}}}, admin: {{{ALONE}}}}}"
    ));
    project.on_demand = ["mail", "admin"].map(String::from).into();
    let empty = State::default();
    let new = ["1: create p-admin-1", "2: create p-mail-1", "3 after 2: create p-web-1"];
    let starts = |state: &State, options: &Options| {
        let lines = show(&project, state, options);
        let starts = lines.iter().filter_map(|line| line.split_once(": start ").map(|it| it.1));
        starts.map(String::from).collect::<Vec<_>>()
    };
    assert_eq!(show(&project, &empty, &up())[..3], new);
    assert_eq!(starts(&empty, &up()), ["web 1"]);
    let named = Options { services: vec!["mail".into()], ..up() };
    assert_eq!(starts(&empty, &named), ["mail 1", "web 1"]);

    // One that runs already goes on, also with a new container.
    let mut state = after_up(&project);
    change(&mut state, "admin", |container| container.state = ContainerState::Created);
    let all = Options { replace: Replace::All, ..up() };
    assert_eq!(starts(&state, &all), ["mail 1", "web 1"]);
}

#[test]
fn a_service_that_others_wait_for_starts_with_them() {
    let mut project = project(&format!(
        "services: {{web: {{{ALONE}, depends_on: {{db: {{condition: service_healthy}}}}}}, \
         db: {{{ALONE}, depends_on: {{init: {{condition: service_completed_successfully}}}}}}, \
         init: {{{ALONE}}}}}"
    ));
    project.on_demand = ["db", "init"].map(String::from).into();
    let lines = show(&project, &State::default(), &up());
    assert_eq!(lines.iter().filter(|line| line.contains(": start ")).count(), 3, "{lines:#?}");
}
