//! The commands that change projects.

use super::World;
use super::answer::{Failure, Result, read};
use super::flags;
use super::open::{Needs, Opened, open};
use super::operations::{Answers, Operations, Settings, Turn, Watches};
use crate::docker;
use crate::load::is_on;
use crate::project::{Follow, Project};
use crate::run::change::{self, Stop};
use crate::run::down::{self, Images};
use crate::run::report::{Context, INTERRUPTED};
use crate::run::subject::Subject;
use crate::run::up::{self, Creation};
use crate::run::{build, one_off, pull, start, wait, watch};
use futures::FutureExt;
use serde::de::DeserializeOwned;
use std::rc::Rc;
use std::time::Duration;
use wci_api::projects::{self, Reference};
use wci_core::{ApiError, RequestBody, Response};

/// Everything to run commands with.
struct Starter<'a> {
    operations: &'a Rc<Operations>,
    world: World,
    body: RequestBody,
}

/// How a command deals with others.
#[derive(Clone, Copy)]
struct Manner {
    name: &'static str,
    turn: Turn,
    answers: Answers,
    shows_time: bool,
    /// Ctrl+C ends it at once. Otherwise it knows itself what to do.
    ends_at_once: bool,
    needs_client: bool,
    watches: Watches,
}

impl Manner {
    fn new(name: &'static str, turn: Turn) -> Manner {
        let (answers, watches) = (Answers::Default, Watches::No);
        Manner {
            name,
            turn,
            answers,
            shows_time: false,
            ends_at_once: true,
            needs_client: false,
            watches,
        }
    }
}

fn answers(yes: bool, ask: bool) -> Answers {
    match (yes, ask) {
        (true, _) => Answers::Yes,
        (false, true) => Answers::Ask,
        (false, false) => Answers::Default,
    }
}

/// Runs a command, and answers with everything that happens.
pub async fn start(
    operations: &Rc<Operations>,
    world: World,
    command: &str,
    body: RequestBody,
) -> Result<Response> {
    let starter = Starter { operations, world, body };
    // A box, so that the largest of them does not make all places larger that wait for one.
    let answer = match command {
        "up" => starter.up().boxed_local(),
        "create" => starter.create().boxed_local(),
        "scale" => starter.scale().boxed_local(),
        "down" => starter.down().boxed_local(),
        "start" => starter.start().boxed_local(),
        "stop" => starter.stop().boxed_local(),
        "restart" => starter.restart().boxed_local(),
        "pause" | "unpause" => starter.pause(command == "pause").boxed_local(),
        "kill" => starter.kill().boxed_local(),
        "rm" => starter.remove().boxed_local(),
        "wait" => starter.wait().boxed_local(),
        "pull" => starter.pull().boxed_local(),
        "run" => starter.run_once().boxed_local(),
        "build" => starter.build().boxed_local(),
        "watch" => starter.watch().boxed_local(),
        _ => return Err(ApiError::not_found(format!("There is no command {command:?}")).into()),
    };
    answer.await
}

impl Starter<'_> {
    /// Takes the body out.
    async fn read<T: DeserializeOwned>(&mut self) -> Result<T> {
        read(std::mem::take(&mut self.body)).await
    }

    async fn open(
        &self,
        reference: &Reference,
        services: &[String],
        needs: Needs,
    ) -> Result<Opened> {
        open(&self.world, reference, services, needs).await
    }

    /// Starts an operation, and watches it.
    fn run<F>(
        self,
        manner: Manner,
        opened: Opened,
        reference: &Reference,
        work: impl FnOnce(Context, Opened) -> F + 'static,
    ) -> Result<Response>
    where
        F: Future<Output = docker::Result<i64>> + 'static,
    {
        let settings = Settings {
            command: manner.name,
            project: opened.name.clone(),
            turn: manner.turn,
            answers: manner.answers,
            parallel: parallel(reference, opened.project.as_ref())?,
            shows_time: manner.shows_time,
            needs_client: manner.needs_client,
            watches: manner.watches,
        };
        let docker = self.world.docker;
        let operation = self.operations.start(&docker, settings, move |context| async move {
            let context = context.with_files(opened.files.clone());
            for warning in &opened.warnings {
                context.warn(warning);
            }
            if !manner.ends_at_once {
                return work(context, opened).await;
            }
            let interruptible = context.clone();
            let work = work(context, opened);
            interruptible.unless_interrupted(work).await.unwrap_or(Ok(INTERRUPTED))
        });
        Ok(operation.watch(docker, None))
    }

    async fn up(mut self) -> Result<Response> {
        let request: projects::Up = self.read().await?;
        let opened = self.open(&request.project, &request.services, Needs::All).await?;
        let manner = Manner {
            answers: answers(request.yes, request.ask),
            shows_time: request.timestamps,
            ends_at_once: false,
            watches: if request.watch { Watches::Yes } else { Watches::No },
            ..Manner::new("up", Turn::Next)
        };
        self.run(manner, opened, &request.project.clone(), move |mut context, opened| async move {
            context.patience = Duration::from_secs(request.patience.unwrap_or_default().into());
            up::up(&context, project_of(opened), &request).await
        })
    }

    async fn create(mut self) -> Result<Response> {
        let request: projects::Create = self.read().await?;
        let opened = self.open(&request.project, &request.services, Needs::All).await?;
        let manner = Manner {
            answers: answers(request.yes, request.ask),
            ..Manner::new("create", Turn::Next)
        };
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            up::check_creation(&request)?;
            let creation = Creation::from(&request);
            up::create(&context, project_of(opened), &creation).await.map(|()| 0)
        })
    }

    async fn scale(mut self) -> Result<Response> {
        let request: projects::Scale = self.read().await?;
        let services: Vec<String> = request.scale.keys().cloned().collect();
        if services.is_empty() {
            return Err(Failure::invalid("There is no service to scale"));
        }
        let opened = self.open(&request.project, &services, Needs::All).await?;
        let manner = Manner::new("scale", Turn::Next);
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            let mut project = project_of(opened);
            if request.no_deps {
                project.select(&services, Follow::Nothing)?;
            }
            let creation =
                Creation { services, starts: true, scale: request.scale, ..Creation::default() };
            up::create(&context, project, &creation).await.map(|()| 0)
        })
    }

    async fn down(mut self) -> Result<Response> {
        let request: projects::Down = self.read().await?;
        let images = match request.rmi.as_deref() {
            None | Some("") => Images::Keep,
            Some("local") => Images::Local,
            Some("all") => Images::All,
            Some(other) => {
                return Err(Failure::invalid(format!(
                    "invalid value for --rmi: {other:?} (legal values are \"local\", \"all\")"
                )));
            }
        };
        let opened = self.open(&request.project, &request.services, Needs::Little).await?;
        let manner = Manner::new("down", Turn::First);
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            let options = down::Options {
                stop: Stop { timeout: request.timeout, shows_output: false },
                volumes: request.volumes,
                removes_orphans: request.remove_orphans
                    || is_set(&request.project, &opened, "COMPOSE_REMOVE_ORPHANS"),
                images,
            };
            let subject = subject(&context, &opened, &request.services);
            down::down(&subject, &options).await.map(|()| 0)
        })
    }

    async fn start(mut self) -> Result<Response> {
        let request: projects::Start = self.read().await?;
        let opened = self.open(&request.project, &request.services, Needs::Little).await?;
        let manner = Manner::new("start", Turn::Next);
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            let subject = subject(&context, &opened, &request.services);
            start::start(&subject, request.wait, request.wait_timeout).await.map(|()| 0)
        })
    }

    async fn stop(mut self) -> Result<Response> {
        let request: projects::Stop = self.read().await?;
        let opened = self.open(&request.project, &request.services, Needs::Little).await?;
        let manner = Manner::new("stop", turn_to_end(&request.services));
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            let subject = subject(&context, &opened, &request.services);
            let how = Stop { timeout: request.timeout, shows_output: false };
            change::stop(&subject, how).await.map(|()| 0)
        })
    }

    async fn restart(mut self) -> Result<Response> {
        let request: projects::Restart = self.read().await?;
        let mut opened = self.open(&request.project, &[], Needs::Little).await?;
        change::check_services(opened.project.as_ref(), &request.services)?;
        if let Some(project) = &mut opened.project {
            project.enable(&request.services);
        }
        let manner = Manner::new("restart", Turn::Next);
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            let subject = subject(&context, &opened, &request.services);
            change::restart(&subject, request.timeout, request.no_deps).await.map(|()| 0)
        })
    }

    async fn pause(mut self, pauses: bool) -> Result<Response> {
        // Both have the same fields.
        let request: projects::Pause = self.read().await?;
        let opened = self.open(&request.project, &request.services, Needs::Little).await?;
        let manner = Manner::new(if pauses { "pause" } else { "unpause" }, Turn::Any);
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            let subject = subject(&context, &opened, &request.services);
            match pauses {
                true => change::pause(&subject).await?,
                false => change::unpause(&subject).await?,
            }
            Ok(0)
        })
    }

    async fn kill(mut self) -> Result<Response> {
        let request: projects::Kill = self.read().await?;
        let opened = self.open(&request.project, &request.services, Needs::Little).await?;
        let manner = Manner::new("kill", turn_to_end(&request.services));
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            let signal = request.signal.as_deref().unwrap_or("SIGKILL");
            let removes_orphans = request.remove_orphans
                || is_set(&request.project, &opened, "COMPOSE_REMOVE_ORPHANS");
            let subject = subject(&context, &opened, &request.services);
            change::kill(&subject, signal, false, removes_orphans).await.map(|_| 0)
        })
    }

    async fn remove(mut self) -> Result<Response> {
        let request: projects::Rm = self.read().await?;
        let opened = self.open(&request.project, &request.services, Needs::Little).await?;
        let turn = if request.stop { turn_to_end(&request.services) } else { Turn::Any };
        let manner = Manner::new("rm", turn);
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            let subject = subject(&context, &opened, &request.services);
            if request.stop {
                change::stop(&subject, Stop::default()).await?;
            }
            let containers = change::stopped(&subject).await?;
            change::remove(&subject, &containers, request.volumes).await.map(|()| 0)
        })
    }

    async fn pull(mut self) -> Result<Response> {
        let request: projects::Pull = self.read().await?;
        let opened = self.open(&request.project, &request.services, Needs::Images).await?;
        let manner = Manner::new("pull", Turn::Any);
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            pull::pull(&context, project_of(opened), &request).await.map(|()| 0)
        })
    }

    async fn build(mut self) -> Result<Response> {
        let request: projects::Build = self.read().await?;
        // Builds can start from services that are not used otherwise.
        let reference = Reference { all_resources: true, ..request.project.clone() };
        let opened = self.open(&reference, &request.services, Needs::Images).await?;
        let manner = Manner::new("build", Turn::Any);
        self.run(manner, opened, &reference, move |context, opened| async move {
            let mut project = project_of(opened);
            up::set_platforms(&mut project)?;
            build::command(&context, project, &request).await
        })
    }

    async fn watch(mut self) -> Result<Response> {
        let request: projects::Watch = self.read().await?;
        let opened = self.open(&request.project, &request.services, Needs::All).await?;
        let watches = if request.stays { Watches::Always } else { Watches::Yes };
        // Otherwise it would go on for ever, and nobody would know.
        let manner =
            Manner { needs_client: !request.stays, watches, ..Manner::new("watch", Turn::Next) };
        let docker = self.world.docker.clone();
        match self.operations.watching(&docker, &opened.name, watches) {
            // The new one has read the files of the project later.
            Some(other) if request.stays => other.interrupt(),
            Some(other) => {
                return Err(ApiError::conflict(format!(
                    "cannot take exclusive lock for project {:?}: operation {} is still watching \
                     it",
                    opened.name,
                    other.id()
                ))
                .into());
            }
            None => {}
        }
        let (operations, name) = (self.operations.clone(), opened.name.clone());
        let rests =
            move || request.stays && operations.watching(&docker, &name, Watches::Yes).is_some();
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            watch::watch(&context, project_of(opened), &request, rests).await
        })
    }

    async fn run_once(mut self) -> Result<Response> {
        let request: projects::Run = self.read().await?;
        let reference = &request.project;
        let services = std::slice::from_ref(&request.service);
        let mut opened = self.open(reference, services, Needs::AllWithJobs).await?;
        let place = self.world.places.place(&self.world.docker, reference).await?;
        let volumes = flags::volumes(&*place, reference, &request.volume).await?;
        let project = opened.project.as_mut().expect("the files are there");
        let given = one_off::given(&request, &project.environment);
        let files = &request.env_from_file;
        let variables = flags::variables(&*place, reference, files, &given).await?;
        one_off::adapt(project, &request, volumes, variables)?;
        let manner =
            Manner { answers: answers(request.yes, request.ask), ..Manner::new("run", Turn::Next) };
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            one_off::run(&context, project_of(opened), &request).await
        })
    }

    async fn wait(mut self) -> Result<Response> {
        let request: projects::Wait = self.read().await?;
        let opened = self.open(&request.project, &[], Needs::Little).await?;
        change::check_services(opened.project.as_ref(), &request.services)?;
        let manner = Manner::new("wait", Turn::Any);
        self.run(manner, opened, &request.project.clone(), move |context, opened| async move {
            let named = Opened { project: None, ..opened };
            let subject = subject(&context, &named, &request.services);
            wait::wait(&subject, request.down_project).await
        })
    }
}

/// Stopping some services has nothing to do with an `up` that goes on. Stopping everything does.
fn turn_to_end(services: &[String]) -> Turn {
    if services.is_empty() { Turn::First } else { Turn::Any }
}

fn project_of(opened: Opened) -> Project {
    opened.project.expect("the files are there")
}

fn subject<'a>(context: &'a Context, opened: &'a Opened, services: &'a [String]) -> Subject<'a> {
    Subject { context, name: &opened.name, project: opened.project.as_ref(), services }
}

/// Whether a variable is set in the shell or in `.env`.
fn is_set(reference: &Reference, opened: &Opened, name: &str) -> bool {
    let own = opened.project.as_ref().map(|project| &project.environment);
    is_on(own.unwrap_or(&reference.environment), name)
}

/// How many requests go on at the same time. There is no limit without `COMPOSE_PARALLEL_LIMIT`.
fn parallel(reference: &Reference, project: Option<&Project>) -> Result<usize> {
    const NAME: &str = "COMPOSE_PARALLEL_LIMIT";
    let environment = project.map_or(&reference.environment, |project| &project.environment);
    let Some(limit) = environment.get(NAME) else { return Ok(usize::MAX) };
    let number: i64 = limit
        .parse()
        .map_err(|_| Failure::invalid(format!("{NAME} must be an integer (found: {limit:?})")))?;
    Ok(usize::try_from(number).ok().filter(|number| *number > 0).unwrap_or(usize::MAX))
}
