//! Compose projects, below `/cauldron/v1/projects`. `docs/docker-api.md` describes the requests.
//! `project-types.ts` in `extension/api-client` has the same types for TypeScript.
//!
//! - Every command is `POST projects/NAME`, and the struct with its name is the body: [`Up`] for
//!   `projects/up`. Fields have the names of the flags. The engine refuses fields that it does not
//!   know.
//! - A command that changes something answers with one [`Event`] in each line. The first one is
//!   [`What::Operation`], and the last one [`What::End`].
//! - If something is wrong with the files, the status is 400, and the body is a [`Refusal`].
//!
//! Times are in milliseconds since 1970.

use crate::Labels;
use crate::build::News;
use crate::environments::{self, Environment, Step};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

fn is_unset<T: Default + PartialEq>(value: &T) -> bool {
    *value == T::default()
}

/// Structs for the body of a request, where everything can be left out.
macro_rules! requests {
    ($($(#[$about:meta])* $name:ident {
        $($(#[$about_field:meta])* $field:ident: $type:ty,)*
    })*) => { $(
        $(#[$about])*
        #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(rename_all = "camelCase", default, deny_unknown_fields)]
        pub struct $name { $(
            $(#[$about_field])*
            #[serde(skip_serializing_if = "is_unset")]
            pub $field: $type,
        )* }
    )* };
}

requests! {
    /// Which project, and how to read its files.
    ///
    /// The files are in a container or in a volume, and paths mean what they mean there. They can be
    /// relative to `folder`. Without a container and a volume, this is a project that exists already,
    /// and only `name` counts. That is enough for commands such as `stop`, `logs` and `down`.
    Reference {
        container: Option<String>,
        volume: Option<String>,
        /// Where the command runs. Without `files`, wci looks for `compose.yaml` here and in the
        /// folders above.
        folder: String,
        /// `--file`. A later one changes what the ones before it say.
        files: Vec<String>,
        /// `--project-directory`. Relative paths in the files start here. Without it, that is the
        /// folder of the first file.
        directory: Option<String>,
        /// `--project-name`
        name: Option<String>,
        /// `--profile`
        profiles: Vec<String>,
        /// `--env-file`. Without it, wci reads `.env` next to the first file.
        env_files: Vec<String>,
        /// The variables of the shell. They win over the ones in `.env`, and `COMPOSE_FILE` and
        /// others work too.
        environment: BTreeMap<String, String>,
        /// `--all-resources`
        all_resources: bool,
        /// `--compatibility`
        compatibility: bool,
        /// Text that counts instead of what is in a file, by path. This is for changes that an editor
        /// has not saved yet, and for the file `-`, which is the standard input of the command.
        contents: BTreeMap<String, String>,
        /// Files of the person that the project does without, such as `~/.aws`. Containers start
        /// without these mounts.
        without: Vec<String>,
    }

    // --- What a project is

    /// Answers with a [`Checked`].
    Check { project: Reference, }

    /// Answers with a [`Configuration`].
    Config {
        project: Reference,
        services: Vec<String>,
        /// `yaml` or `json`.
        format: Option<String>,
        /// Print only this about the project, one per line: `services`, `volumes`, `networks`,
        /// `models`, `images`, `profiles`, `environment` or `variables`.
        only: Option<String>,
        /// The hash of the settings of these services, or of all of them for `*`.
        hash: Option<String>,
        no_interpolate: bool,
        no_normalize: bool,
        no_consistency: bool,
        no_path_resolution: bool,
        no_env_resolution: bool,
        resolve_image_digests: bool,
        lock_image_digests: bool,
    }

    /// Answers with a list of [`Container`].
    Ps {
        project: Reference,
        services: Vec<String>,
        /// Also those that have stopped.
        all: bool,
        /// Also those of services that are not in the files. `Some(false)` is `--orphans=false`.
        orphans: Option<bool>,
    }

    /// Answers with a list of [`Image`].
    Images { project: Reference, services: Vec<String>, }

    /// Answers with a list of [`Volume`](crate::volumes::Volume).
    Volumes { project: Reference, services: Vec<String>, }

    /// Answers with a list of [`Processes`].
    Top { project: Reference, services: Vec<String>, }

    /// Answers with an [`Address`].
    Port {
        project: Reference,
        service: String,
        port: u16,
        /// `tcp` without it.
        protocol: Option<String>,
        index: Option<u32>,
    }

    /// Answers with JSON lines: [`Event`]s that are a [`What::Log`] or a [`What::Container`], and
    /// [`What::End`] as the last one.
    Logs {
        project: Reference,
        services: Vec<String>,
        follow: bool,
        /// How many lines of each container to start with.
        tail: Option<u64>,
        /// A date such as `2026-01-02T13:23:37Z`, or how long ago: `42m`.
        since: Option<String>,
        until: Option<String>,
        /// Which one, if the service has several containers.
        index: Option<u32>,
        timestamps: bool,
    }

    /// Answers with one [`ContainerEvent`] in each line.
    Events {
        project: Reference,
        services: Vec<String>,
        since: Option<String>,
        until: Option<String>,
    }

    /// Answers with a [`Ready`].
    Exec {
        project: Reference,
        service: String,
        command: Vec<String>,
        index: Option<u32>,
        detach: bool,
        tty: bool,
        /// `NAME=value`, or only `NAME` for the value in the shell.
        env: Vec<String>,
        user: Option<String>,
        workdir: Option<String>,
        privileged: bool,
    }

    // --- What changes a project

    Create {
        project: Reference,
        services: Vec<String>,
        build: bool,
        no_build: bool,
        /// `always`, `missing`, `never` or `build`.
        pull: Option<String>,
        /// Leave out what a pull says about the layers of an image.
        quiet_pull: bool,
        force_recreate: bool,
        no_recreate: bool,
        remove_orphans: bool,
        /// How many containers a service gets, by its name.
        scale: BTreeMap<String, i64>,
        /// Yes to every question, as `--yes` does.
        yes: bool,
        /// Ask with [`What::Question`], and wait for the answer. Without `yes` and `ask`, the answer
        /// is the default.
        ask: bool,
    }

    Up {
        project: Reference,
        services: Vec<String>,
        build: bool,
        no_build: bool,
        /// `always`, `missing`, `never` or `build`.
        pull: Option<String>,
        /// Leave out what a pull says about the layers of an image.
        quiet_pull: bool,
        force_recreate: bool,
        no_recreate: bool,
        remove_orphans: bool,
        /// How many containers a service gets, by its name.
        scale: BTreeMap<String, i64>,
        /// Yes to every question, as `--yes` does.
        yes: bool,
        /// Ask with [`What::Question`], and wait for the answer. Without `yes` and `ask`, the answer
        /// is the default.
        ask: bool,
        /// End when everything has started. Without it, `up` goes on with the output of the
        /// containers until all of them have stopped.
        detach: bool,
        no_start: bool,
        no_deps: bool,
        always_recreate_deps: bool,
        renew_anon_volumes: bool,
        /// In seconds, before a container that has to stop is killed.
        timeout: Option<i64>,
        /// End when all services are running, and healthy if they have a health check.
        wait: bool,
        /// In seconds.
        wait_timeout: Option<u64>,
        /// Only the output of these services.
        attach: Vec<String>,
        no_attach: Vec<String>,
        attach_dependencies: bool,
        abort_on_container_exit: bool,
        abort_on_container_failure: bool,
        /// Implies `abort_on_container_exit`.
        exit_code_from: Option<String>,
        /// Adds [`Log::timestamp`] to all output.
        timestamps: bool,
        /// Also do what `watch` does.
        watch: bool,
        /// Start each new service as soon as its own image and its dependencies are there. Without
        /// this, everything waits for all images, as in Docker Compose. Only with `detach`.
        early: bool,
        /// For so many seconds after its start, an unhealthy container can still get ready. Without
        /// this, those that wait for it give up at once, as in Docker Compose.
        patience: Option<u32>,
    }

    Down {
        project: Reference,
        services: Vec<String>,
        /// Also the named volumes of the project, with all their data.
        volumes: bool,
        remove_orphans: bool,
        /// `all`, or `local` for only the images that have no name of their own in the Compose file.
        rmi: Option<String>,
        timeout: Option<i64>,
    }

    Start { project: Reference, services: Vec<String>, wait: bool, wait_timeout: Option<u64>, }

    /// `timeout` is how many seconds the programs get before they are killed.
    Stop { project: Reference, services: Vec<String>, timeout: Option<i64>, }

    Restart { project: Reference, services: Vec<String>, timeout: Option<i64>, no_deps: bool, }

    Pause { project: Reference, services: Vec<String>, }

    Unpause { project: Reference, services: Vec<String>, }

    Kill {
        project: Reference,
        services: Vec<String>,
        /// `SIGKILL` without it.
        signal: Option<String>,
        remove_orphans: bool,
    }

    /// Removes containers that have stopped.
    Rm {
        project: Reference,
        services: Vec<String>,
        /// Stop them first.
        stop: bool,
        /// Also their anonymous volumes.
        volumes: bool,
    }

    Scale { project: Reference, scale: BTreeMap<String, i64>, no_deps: bool, }

    Pull {
        project: Reference,
        services: Vec<String>,
        include_deps: bool,
        ignore_buildable: bool,
        ignore_pull_failures: bool,
        /// `missing` or `always`.
        policy: Option<String>,
        quiet: bool,
    }

    Build {
        project: Reference,
        services: Vec<String>,
        /// `NAME=value`, or only `NAME` for the value in the shell.
        build_arg: Vec<String>,
        no_cache: bool,
        pull: bool,
        with_dependencies: bool,
        /// Only look for mistakes in the Dockerfiles. If there are any, the code is 1.
        check: bool,
    }

    /// Prepares a container for one command, and says so with [`What::Ready`]. The client then
    /// attaches to it and starts it, with Docker's API.
    Run {
        project: Reference,
        service: String,
        command: Vec<String>,
        /// Also start it, and end.
        detach: bool,
        /// Remove the container when it has ended.
        rm: bool,
        /// Whether it gets a terminal. `Some(false)` is `--no-tty`.
        tty: Option<bool>,
        interactive: Option<bool>,
        /// `NAME=value`, or only `NAME` for the value in the shell.
        env: Vec<String>,
        env_from_file: Vec<String>,
        entrypoint: Option<String>,
        user: Option<String>,
        workdir: Option<String>,
        name: Option<String>,
        label: Vec<String>,
        /// As in `docker run`: `8080:80`.
        publish: Vec<String>,
        service_ports: bool,
        use_aliases: bool,
        /// As in `docker run`: `./data:/data`.
        volume: Vec<String>,
        cap_add: Vec<String>,
        cap_drop: Vec<String>,
        build: bool,
        /// `always`, `missing` or `never`.
        pull: Option<String>,
        quiet_pull: bool,
        no_deps: bool,
        no_recreate: bool,
        remove_orphans: bool,
        yes: bool,
        ask: bool,
    }

    /// Waits until a container of these services stops. The code is what its program returned.
    Wait {
        project: Reference,
        services: Vec<String>,
        /// Then remove the project.
        down_project: bool,
    }

    /// Copies changed files into containers, or makes them anew, as `develop.watch` in the files
    /// says. It ends when the last client leaves.
    Watch {
        project: Reference,
        services: Vec<String>,
        no_up: bool,
        prune: bool,
        /// Go on without a client, until the containers of the project are stopped or removed. As
        /// long as somebody else watches the project, this does nothing.
        stays: bool,
        /// Files that are newer than this count as changed. In milliseconds since 1970.
        since: Option<i64>,
    }

    /// `POST projects/operations/ID/answer`
    Answer { question: u32, yes: bool, }
}

// --- Answers

/// Why a request failed. `problems` is empty if it is not about the files.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Refusal {
    pub message: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub problems: Vec<Problem>,
}

/// What is wrong with the files of a project, and what is in them.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Checked {
    /// Not there if the files do not get far enough to have one.
    pub name: Option<String>,
    /// There can be services although there are problems.
    pub problems: Vec<Problem>,
    /// In the order of the files.
    pub services: Vec<Outline>,
    /// Everything that was read, also `.env` and included files. Check again when one of them
    /// changes.
    pub files: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Severity {
    /// Nothing can start.
    #[default]
    Error,
    Warning,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Problem {
    pub severity: Severity,
    /// In the words of Docker Compose, if it checks this too.
    pub message: String,
    /// For example `services.web.ports[0]`. Not there if it is about a whole file.
    pub field: Option<String>,
    /// Not there if it is not about something in a file.
    pub range: Option<TextRange>,
}

/// Lines and columns start at 1. Columns count UTF-16 units, as JavaScript does.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TextRange {
    /// The path, as the container or the volume sees it.
    pub file: String,
    pub line: u32,
    pub column: u32,
    /// The first place that no longer belongs to it.
    pub end_line: u32,
    pub end_column: u32,
}

/// What a file says about a service.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Outline {
    pub name: String,
    /// Its name in the first file that has it.
    pub range: TextRange,
    /// Not there if it is built.
    pub image: Option<String>,
    pub profiles: Vec<String>,
    /// Whether `up` starts it with the profiles of this request.
    pub enabled: bool,
    /// How many containers it gets.
    pub scale: i64,
    pub depends_on: Vec<Dependency>,
    pub ports: Vec<DeclaredPort>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Dependency {
    pub service: String,
    /// `service_started`, `service_healthy` or `service_completed_successfully`.
    pub condition: String,
    pub required: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DeclaredPort {
    pub address: String,
    /// Not there if any free port will do. It can be a range: `8000-8010`.
    pub published: Option<String>,
    pub target: u16,
    pub protocol: String,
}

/// The project after all files, variables and defaults, as text.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Configuration {
    pub text: String,
    /// For example about variables that have no value.
    pub warnings: Vec<String>,
}

/// One project in the answer to `GET projects`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Summary {
    pub name: String,
    /// As in `docker compose ls`: `running(2), exited(1)`. Empty without containers.
    pub status: String,
    /// What reads its files again, for example for another `up`. Not there if its containers do not
    /// say it.
    pub files: Option<Reference>,
    pub containers: Vec<Container>,
    /// What is happening to it right now.
    pub operations: Vec<Operation>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Container {
    pub id: String,
    /// `counter-web-1`
    pub name: String,
    /// Without the project in front, as in front of its output: `web-1`.
    pub short_name: String,
    pub service: String,
    /// The number in its name. Not there for a container that `run` has made.
    pub number: Option<u32>,
    pub image: String,
    pub command: String,
    pub created: u64,
    /// `created`, `running`, `paused`, `restarting`, `removing`, `exited` or `dead`.
    pub state: String,
    /// For people: `Up 2 minutes (healthy)`.
    pub status: String,
    /// `starting`, `healthy` or `unhealthy`. Not there without a health check.
    pub health: Option<String>,
    /// 0 as long as it runs.
    pub exit_code: i64,
    pub ports: Vec<OpenPort>,
    pub networks: Vec<String>,
    /// The names of volumes, and paths.
    pub mounts: Vec<String>,
    pub labels: Labels,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OpenPort {
    pub address: String,
    /// Not there if the port is not open outside of the network.
    pub published: Option<u16>,
    pub target: u16,
    pub protocol: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Image {
    /// The container that uses it.
    pub container: String,
    pub id: String,
    pub repository: String,
    pub tag: String,
    pub platform: String,
    pub size: i64,
    pub created: Option<u64>,
    /// When it got its name here, by a download or a build.
    pub last_tag_time: Option<u64>,
}

/// The processes of one container, as `ps` in Docker prints them.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Processes {
    pub container: String,
    pub name: String,
    pub service: String,
    /// What each column means: `UID`, `PID`, ...
    pub titles: Vec<String>,
    pub processes: Vec<Vec<String>>,
}

/// Where a port of a service is open.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Address {
    pub address: String,
    pub port: u16,
}

/// A program that is ready to start, with `POST /exec/ID/start`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Ready {
    pub exec: String,
    pub container: String,
}

/// One line of `events`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ContainerEvent {
    pub time: u64,
    /// `create`, `start`, `die`, ... as Docker calls them.
    pub action: String,
    pub container: String,
    pub service: String,
    /// `image`, `name`, and the labels that are not from Docker Compose.
    pub attributes: BTreeMap<String, String>,
}

// --- Operations

/// A command that changes a project. It goes on when the client that started it leaves.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Operation {
    pub id: String,
    /// `up`, `down`, `pull`, ...
    pub command: String,
    pub project: String,
    pub started: u64,
    /// Not there as long as it goes on, like `code`.
    pub ended: Option<u64>,
    /// As in [`What::End`].
    pub code: Option<i64>,
    pub error: Option<String>,
}

/// One line of an operation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Event {
    pub time: u64,
    #[serde(flatten)]
    pub what: What,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum What {
    /// Always the first line.
    Operation {
        id: String,
        command: String,
        project: String,
    },
    Progress(Progress),
    /// An image is being built.
    Build(Box<BuildNews>),
    /// What Docker Compose writes as a log line, for example that a variable has no value.
    Message {
        level: Level,
        text: String,
    },
    /// Nothing goes on before the [`Answer`].
    Question {
        question: u32,
        text: String,
        default: bool,
    },
    /// Somebody has answered a question, so nobody else has to.
    Answer {
        question: u32,
        yes: bool,
    },
    /// From here on comes the output of these containers. The names are the ones in [`Log`].
    Attach {
        names: Vec<String>,
    },
    Log(Log),
    Container(Change),
    /// `run` has made this container, and it waits for the client to start it.
    Ready {
        container: String,
        name: String,
    },
    /// Only for [`environments`](crate::environments), like the next two.
    Step(Step),
    /// All containers of the environment, again after each change.
    Containers {
        containers: Vec<environments::Container>,
    },
    /// It can be opened now. Commands of its project can still go on.
    Environment {
        environment: Box<Environment>,
    },
    /// Always the last line. `code` is what the command returns. `error` says why, if the containers
    /// do not.
    End {
        code: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Level {
    Info,
    Warning,
    Error,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    #[default]
    Container,
    Network,
    Volume,
    Image,
    Layer,
    Project,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    #[default]
    Working,
    Done,
    Warning,
    Error,
}

/// Something has a new state. Events with the same `id` are about the same thing, so they share a
/// line.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Progress {
    /// As Docker Compose shows it: `Container counter-web-1`, or the ID of a layer.
    pub id: String,
    /// For a layer: the `id` of its image.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub kind: Kind,
    /// Without the kind in front: `counter-web-1`.
    pub name: String,
    /// For containers and images.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub service: Option<String>,
    pub status: Status,
    /// `Creating`, `Created`, `Waiting`, `Healthy`, ...
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
    /// In bytes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<u32>,
    /// Nothing is wrong with this one. It has not started because something else has failed.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_given_up: bool,
    /// The container goes on as before, because the one that the files ask for now could not start.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_kept: bool,
}

/// News about the build of an image. A command can build several at the same time. The names of the
/// steps start with the service then, as in `[web 2/4] RUN make`. A `digest` stands for the same step
/// in the whole operation.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct BuildNews {
    pub service: String,
    /// What the build does after this news, for a display with one line for each image.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub now: Option<BuildStep>,
    /// One line of the answer to `POST /cauldron/v1/build`.
    #[serde(flatten)]
    pub news: News,
}

/// The step of a build that is at work. Of several, the one that something was heard of last.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct BuildStep {
    /// `[2/4] RUN make`
    pub name: String,
    pub started: u64,
    /// The last line that its program has printed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Stream {
    #[default]
    Stdout,
    Stderr,
}

/// A line of output, without the end of the line. What `watch` does comes with the name `#watch`, and
/// an empty `container` and `service`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Log {
    pub container: String,
    /// What Docker Compose writes in front of it: `web-1`.
    pub name: String,
    pub service: String,
    pub stream: Stream,
    pub text: String,
    /// To the nanosecond, if the request asks for it: `2026-01-02T13:23:37.123456789Z`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
}

/// A container whose output is shown has started or stopped.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Change {
    pub container: String,
    pub name: String,
    pub service: String,
    pub state: ContainerState,
    /// What its program returned, for [`ContainerState::Exited`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<i64>,
    /// For [`ContainerState::Exited`]: the restart policy starts it again.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub restarting: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ContainerState {
    #[default]
    Created,
    Started,
    Restarted,
    Stopped,
    Recreated,
    Exited,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn requests_have_the_names_of_the_flags() {
        let up = Up {
            project: Reference {
                container: Some("3f1c9e".into()),
                folder: "/work/counter".into(),
                profiles: vec!["debug".into()],
                environment: BTreeMap::from([("TAG".into(), "2".into())]),
                ..Reference::default()
            },
            services: vec!["web".into()],
            detach: true,
            force_recreate: true,
            ..Up::default()
        };
        let expected = json!({
            "project": {
                "container": "3f1c9e", "folder": "/work/counter", "profiles": ["debug"],
                "environment": {"TAG": "2"},
            },
            "services": ["web"], "detach": true, "forceRecreate": true,
        });
        assert_eq!(serde_json::to_value(&up).unwrap(), expected);
        assert_eq!(serde_json::from_value::<Up>(expected).unwrap(), up);
    }

    #[test]
    fn unknown_options_are_refused() {
        let error = serde_json::from_value::<Down>(json!({"project": {}, "volume": true}));
        assert!(error.unwrap_err().to_string().contains("unknown field `volume`"));
    }

    #[test]
    fn events_carry_their_type_and_time() {
        let progress = Progress {
            id: "Container counter-web-1".into(),
            name: "counter-web-1".into(),
            service: Some("web".into()),
            text: "Creating".into(),
            ..Progress::default()
        };
        let cases = [
            (
                What::Progress(progress),
                json!({
                    "time": 5, "type": "progress", "id": "Container counter-web-1",
                    "kind": "container", "name": "counter-web-1", "service": "web",
                    "status": "working", "text": "Creating",
                }),
            ),
            (What::End { code: 0, error: None }, json!({"time": 5, "type": "end", "code": 0})),
            (
                What::Message { level: Level::Warning, text: "a".into() },
                json!({"time": 5, "type": "message", "level": "warning", "text": "a"}),
            ),
        ];
        for (what, expected) in cases {
            let event = Event { time: 5, what };
            assert_eq!(serde_json::to_value(&event).unwrap(), expected);
            assert_eq!(serde_json::from_value::<Event>(expected).unwrap(), event);
        }
    }
}
