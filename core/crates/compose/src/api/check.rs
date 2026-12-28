//! What is wrong with the files of a project, and what is in them. An editor asks for this while
//! people type, so there is an answer for files with any kind of mistake.

use super::World;
use super::answer::{Failure, Result, describe, json, range};
use super::open::read_to_run;
use crate::files::Sources;
use crate::load::{Model, short_ports};
use crate::project::has_profile;
use crate::room::{Deadline, TOO_SLOW};
use crate::value::{Node, Value};
use futures::future::{Either, select};
use std::pin::pin;
use std::time::Duration;
use wci_api::projects::{Check, Checked, DeclaredPort, Dependency, Outline, Refusal};
use wci_core::Response;

/// An editor checks a project while people type, on the engine's thread.
const TIME_LIMIT: Duration = Duration::from_secs(5);

pub async fn check(world: &World, request: Check) -> Result<Response> {
    let deadline = Deadline::for_docker(&world.docker, TIME_LIMIT);
    let read = read_to_run(world, &request.project, &[], |load| {
        load.deadline = Some(deadline.clone());
    });
    let loaded = match select(pin!(read), world.docker.sleep(TIME_LIMIT)).await {
        Either::Left((result, _)) => {
            if deadline.is_over() {
                return Err(timed_out());
            }
            result?
        }
        Either::Right(((), _)) => return Err(timed_out()),
    };
    let model = loaded.model.as_ref();
    let name = model.map(|model| model.name.clone()).filter(|name| !name.is_empty());
    Ok(json(
        200,
        &Checked {
            name,
            problems: describe(&loaded.problems, &loaded.sources),
            services: model.map_or(Vec::new(), |model| outline(model, &loaded.sources)),
            files: loaded.sources.iter().map(|source| source.path.clone()).collect(),
        },
    ))
}

fn timed_out() -> Failure {
    Failure {
        status: 504,
        refusal: Refusal { message: TOO_SLOW.into(), problems: Vec::new() },
        warnings: Vec::new(),
    }
}

fn outline(model: &Model, sources: &Sources) -> Vec<Outline> {
    let Some(services) = model.root.get("services").and_then(Node::map) else { return Vec::new() };
    let names = services.keys_as_written().into_iter();
    let services = names.filter_map(|name| {
        let service = services.get(name)?;
        let profiles = texts(service.get("profiles"));
        Some(Outline {
            name: name.into(),
            range: range(sources, services.key_span(name)).unwrap_or_default(),
            image: service.text_of("image").filter(|image| !image.is_empty()).map(Into::into),
            enabled: has_profile(&profiles, &model.profiles),
            profiles,
            scale: scale(service),
            depends_on: dependencies(service.get("depends_on")),
            ports: ports(service.get("ports")),
        })
    });
    services.collect()
}

fn texts(node: Option<&Node>) -> Vec<String> {
    let items = node.and_then(Node::list).into_iter().flatten();
    items.filter_map(|item| item.text().map(Into::into)).collect()
}

/// Numbers can be written as texts, because of variables.
fn number(node: Option<&Node>) -> Option<i64> {
    match &node?.value {
        Value::List(_) | Value::Map(_) => None,
        value => value.to_string().parse().ok(),
    }
}

fn scale(service: &Node) -> i64 {
    let deploy = service.get("deploy");
    let replicas = deploy.and_then(|deploy| number(deploy.get("replicas")));
    number(service.get("scale")).or(replicas).unwrap_or(1)
}

/// In the long form there is a map, and in the short one only names.
fn dependencies(node: Option<&Node>) -> Vec<Dependency> {
    let started = |service: &str| Dependency {
        service: service.into(),
        condition: "service_started".into(),
        required: true,
    };
    let Some(map) = node.and_then(Node::map) else {
        return texts(node).iter().map(|service| started(service)).collect();
    };
    let dependencies = map.keys_as_written().into_iter().map(|service| {
        let mut dependency = started(service);
        let settings = map.get(service);
        if let Some(condition) = settings.and_then(|settings| settings.text_of("condition")) {
            dependency.condition = condition.into();
        }
        let required = settings.and_then(|settings| settings.get("required"));
        dependency.required = required.is_none_or(|node| node.value != Value::Bool(false));
        dependency
    });
    dependencies.collect()
}

fn ports(node: Option<&Node>) -> Vec<DeclaredPort> {
    let items = node.and_then(Node::list).into_iter().flatten();
    let long = items.flat_map(|port| match &port.value {
        Value::Map(_) => vec![port.clone()],
        Value::List(_) => Vec::new(),
        // Whatever is wrong with it is among the problems.
        short => short_ports(&short.to_string(), port.span).unwrap_or_default(),
    });
    let declared = long.filter_map(|port| {
        let published = port.get("published").map(|port| port.value.to_string());
        Some(DeclaredPort {
            address: port.text_of("host_ip").unwrap_or_default().into(),
            published: published.filter(|port| !port.is_empty()),
            target: number(port.get("target"))?.try_into().ok()?,
            protocol: port.text_of("protocol").unwrap_or("tcp").into(),
        })
    });
    declared.collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{Origin, Place, Places};
    use crate::docker::{Client, Docker, Result as DockerResult, read_all};
    use crate::files::{Files, Kind};
    use futures::future::{FutureExt, LocalBoxFuture, pending, ready};
    use std::cell::Cell;
    use std::io;
    use std::rc::Rc;
    use std::time::Duration;
    use wci_api::Time;
    use wci_api::projects::Reference;
    use wci_core::host::Clock;
    use wci_core::{ApiError, Request, Response};
    use wci_stand_ins::Simulation;

    struct ClockDocker(Rc<Simulation>);

    impl Docker for ClockDocker {
        fn request(&self, _: Request) -> LocalBoxFuture<'static, Response> {
            ready(ApiError::not_found("unused").into()).boxed_local()
        }

        fn spawn(&self, _: LocalBoxFuture<'static, ()>) {}

        fn sleep(&self, time: Duration) -> LocalBoxFuture<'static, ()> {
            let clock = self.0.clock.clone();
            async move { clock.sleep(time).await }.boxed_local()
        }

        fn now(&self) -> Time {
            self.0.clock.now()
        }

        fn random(&self, _: &mut [u8]) {}
    }

    struct SlowPlace {
        docker: Client,
        delay: Duration,
    }

    impl Files for SlowPlace {
        fn read<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>> {
            let docker = self.docker.clone();
            let delay = self.delay;
            let is_compose = path == "/compose.yaml";
            async move {
                docker.sleep(delay).await;
                if is_compose {
                    Ok(b"services: { web: { image: alpine } }\n".to_vec())
                } else {
                    Err(io::ErrorKind::NotFound.into())
                }
            }
            .boxed_local()
        }

        fn kind<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, Option<Kind>> {
            ready((path == "/compose.yaml").then_some(Kind::File)).boxed_local()
        }
    }

    impl Place for SlowPlace {}

    struct SlowPlaces(Duration);

    impl Places for SlowPlaces {
        fn place(
            &self,
            docker: &Client,
            _: &Reference,
        ) -> LocalBoxFuture<'static, DockerResult<Rc<dyn Place>>> {
            let place = Rc::new(SlowPlace { docker: docker.clone(), delay: self.0 });
            ready(Ok(place as Rc<dyn Place>)).boxed_local()
        }

        fn describe(&self, _: &Origin) -> Option<Reference> {
            None
        }
    }

    #[test]
    fn a_check_stops_at_its_time_limit() {
        let simulation = Rc::new(Simulation::new());
        let world = World::new(
            Rc::new(ClockDocker(simulation.clone())),
            Rc::new(SlowPlaces(Duration::from_secs(60))),
        );
        let started = simulation.clock.now();
        let request = Check { project: Reference { folder: "/".into(), ..Reference::default() } };
        let response: Response =
            simulation.run(check(&world, request)).unwrap_or_else(Response::from);
        let elapsed = simulation.clock.now().since(started);
        assert_eq!(response.status, 504);
        assert!(elapsed <= Duration::from_secs(10), "check took {elapsed:?}");
        let bytes = simulation.run(read_all(response.body)).unwrap();
        let refusal: Refusal = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(refusal.message, TOO_SLOW);
        assert!(refusal.problems.is_empty(), "{refusal:?}");
    }

    struct HungPlace;

    impl Files for HungPlace {
        fn read<'a>(&'a self, _: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>> {
            pending().boxed_local()
        }

        fn kind<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, Option<Kind>> {
            ready((path == "/compose.yaml").then_some(Kind::File)).boxed_local()
        }
    }

    impl Place for HungPlace {}

    struct HungPlaces;

    impl Places for HungPlaces {
        fn place(
            &self,
            _: &Client,
            _: &Reference,
        ) -> LocalBoxFuture<'static, DockerResult<Rc<dyn Place>>> {
            ready(Ok(Rc::new(HungPlace) as Rc<dyn Place>)).boxed_local()
        }

        fn describe(&self, _: &Origin) -> Option<Reference> {
            None
        }
    }

    #[test]
    fn a_check_stops_even_if_reading_never_answers() {
        let simulation = Rc::new(Simulation::new());
        let world = World::new(Rc::new(ClockDocker(simulation.clone())), Rc::new(HungPlaces));
        let started = simulation.clock.now();
        let request = Check { project: Reference { folder: "/".into(), ..Reference::default() } };
        let response: Response =
            simulation.run(check(&world, request)).unwrap_or_else(Response::from);
        let elapsed = simulation.clock.now().since(started);
        assert_eq!(response.status, 504);
        assert_eq!(elapsed, TIME_LIMIT);
        let bytes = simulation.run(read_all(response.body)).unwrap();
        let refusal: Refusal = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(refusal.message, TOO_SLOW);
        assert!(refusal.problems.is_empty(), "{refusal:?}");
    }

    struct TickingDocker {
        simulation: Rc<Simulation>,
        ticks: Cell<u64>,
    }

    impl Docker for TickingDocker {
        fn request(&self, _: Request) -> LocalBoxFuture<'static, Response> {
            ready(ApiError::not_found("unused").into()).boxed_local()
        }

        fn spawn(&self, _: LocalBoxFuture<'static, ()>) {}

        fn sleep(&self, time: Duration) -> LocalBoxFuture<'static, ()> {
            let clock = self.simulation.clock.clone();
            async move { clock.sleep(time).await }.boxed_local()
        }

        fn now(&self) -> Time {
            let now = self.ticks.get();
            self.ticks.set(now + 1_000_000_000);
            Time(now)
        }

        fn random(&self, _: &mut [u8]) {}
    }

    struct LargePlace(String);

    impl Files for LargePlace {
        fn read<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, io::Result<Vec<u8>>> {
            let body = if path == "/compose.yaml" {
                Ok(self.0.as_bytes().to_vec())
            } else {
                Err(io::ErrorKind::NotFound.into())
            };
            ready(body).boxed_local()
        }

        fn kind<'a>(&'a self, path: &'a str) -> LocalBoxFuture<'a, Option<Kind>> {
            ready((path == "/compose.yaml").then_some(Kind::File)).boxed_local()
        }
    }

    impl Place for LargePlace {}

    struct LargePlaces(String);

    impl Places for LargePlaces {
        fn place(
            &self,
            _: &Client,
            _: &Reference,
        ) -> LocalBoxFuture<'static, DockerResult<Rc<dyn Place>>> {
            ready(Ok(Rc::new(LargePlace(self.0.clone())) as Rc<dyn Place>)).boxed_local()
        }

        fn describe(&self, _: &Origin) -> Option<Reference> {
            None
        }
    }

    #[test]
    fn a_check_returns_504_when_the_cpu_deadline_expires() {
        let simulation = Rc::new(Simulation::new());
        let services: String = (0..200)
            .map(|i| format!("  s{i}: {{ image: alpine, environment: {{ A: 1 }} }}\n"))
            .collect();
        let compose = format!("services:\n{services}");
        let docker = Rc::new(TickingDocker { simulation: simulation.clone(), ticks: Cell::new(0) });
        let world = World::new(docker, Rc::new(LargePlaces(compose)));
        let request = Check { project: Reference { folder: "/".into(), ..Reference::default() } };
        let response: Response =
            simulation.run(check(&world, request)).unwrap_or_else(Response::from);
        assert_eq!(response.status, 504);
        let bytes = simulation.run(read_all(response.body)).unwrap();
        let refusal: Refusal = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(refusal.message, TOO_SLOW);
        assert!(refusal.problems.is_empty(), "{refusal:?}");
    }
}
