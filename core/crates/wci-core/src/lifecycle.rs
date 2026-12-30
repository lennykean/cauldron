//! What containers go through: create, start, stop, restart, kill, wait and remove.
//!
//! While a container runs, one task looks after it: [`Engine::supervise`]. It moves the output to
//! the log and decides what happens when the program ends. Everybody else only sends signals and
//! waits for the container's state to change.

use crate::api::{ApiError, Response, Result, json_line};
use crate::container::{Container, Definition, NetworkUse, Phase, State, applies, next_delay};
use crate::engine::ProcessOf;
use crate::files::ORDINARY;
use crate::host::{
    ContainerSpec, Exit, ImageStore, Mount, NetworkConnection, Output, Place, Process, Program,
    ProvidedFile, Runtime, RuntimeError, TerminalSize,
};
use crate::images::StoredImage;
use crate::mounts::{IfMissing, MountPoint};
use crate::own;
use crate::query::Query;
use crate::running::Running;
use crate::{Engine, Host, config, events, health, mounts, names, networks, security, sharing};
use futures::future::{Either, LocalBoxFuture, select};
use futures::stream::{self, StreamExt};
use std::collections::BTreeMap;
use std::net::IpAddr;
use std::pin::pin;
use std::rc::Rc;
use std::time::Duration;
use wci_api::containers::{
    Config, ContainerCreated, CreateContainer, Doing, HostConfig, WaitError, WaitResult,
};
use wci_api::environments::CACHE;
use wci_api::networks::EndpointSettings;
use wci_api::runs::MADE_UP;
use wci_api::{Time, short_id, signals};

/// How long a program gets after a stop signal, if nobody has chosen something else.
const STOP_TIMEOUT: i64 = 10;
/// How long to wait for a program to disappear after `SIGKILL`. It should not take any time.
const KILL_TIMEOUT: Duration = Duration::from_secs(10);
/// How often to choose other ports because programs on the PC have them.
const MOST_ATTEMPTS: usize = 100;
/// How long to wait for more output when a program has ended. Another program that it has started
/// can keep the output open forever.
const LAST_OUTPUT: Duration = Duration::from_secs(2);

/// Where the numbers of a container's programs can begin: after those that Linux gives its own programs, and
/// with at most five digits for a long time.
const FIRST_PIDS: std::ops::Range<u32> = 300..30_300;

/// The search path if the image does not set one, as in Docker.
const DEFAULT_PATH: &str = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/// The machine answers at this address in every container, see `machine/src/dns.ts`.
const RESOLVER: &str = "127.0.0.11";

/// What `host-gateway` stands for: this PC, as in Docker Desktop. The machine leads connections there
/// to published ports, and all others to the PC itself, see `machine/src/outside.ts`.
const THIS_PC: &str = "192.168.65.254";

/// Another one at each start, so that the number in an old lock file belongs to nobody. Programs that the browser
/// has ended together with the page have left theirs.
fn last_pid(now: Time) -> u32 {
    FIRST_PIDS.start + (now.milliseconds() % FIRST_PIDS.len() as u64) as u32
}

/// Whether a request has changed anything. If not, the answer has status 304.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Changed {
    Yes,
    No,
}

impl From<Changed> for Response {
    fn from(changed: Changed) -> Self {
        Response::empty(if changed == Changed::Yes { 204 } else { 304 })
    }
}

/// Containers mount these to have the time zone of the PC.
const TIME_ZONE: [&str; 2] = ["/etc/localtime", "/etc/timezone"];

/// What goes on with a container. Its end is news too: after a start that failed, no other event would come.
struct Undertaking<H: Host> {
    engine: Engine<H>,
    container: Rc<Container<H>>,
}

impl<H: Host> Drop for Undertaking<H> {
    fn drop(&mut self) {
        self.container.doing.set(None);
        self.engine.emit_doing(&self.container);
    }
}

impl<H: Host> Engine<H> {
    // --- Create

    pub(crate) async fn create(
        &self,
        name: Option<&str>,
        platform: Option<&str>,
        body: &str,
    ) -> Result<Response> {
        let (options, mut warnings) = config::parse(body)?;
        let CreateContainer { mut config, host_config: mut host, mut networking_config } = options;
        if config.image.is_empty() {
            return Err(ApiError::invalid("Image is missing"));
        }
        let ours = self.take_own_labels(&mut config.labels);
        if !ours.is_empty() {
            let names = ours.join(", ");
            warnings.push(format!("Only Cauldron can give labels such as {names}"));
        }
        let image = self.mark_image(self.image_for(&config.image, platform)?).await?;
        self.ask_for_neighbours(&host, &networking_config).await;
        self.settle_sharing(&mut config, &mut host, &mut networking_config, &mut warnings)?;
        config::fill_in(&mut config, &image.file.config);
        config::check(&mut config)?;
        let has_swap = host.memory_swap > 0;
        config::check_host(&mut host, &self.machine)?;
        if has_swap {
            warnings.push(config::NO_SWAP_WARNING.into());
        }
        security::check(&host, &mut warnings)?;
        let from_others = self.mounts_of_others(&host)?;
        let mut mounts = mounts::parse(&config, &host, from_others)?;
        self.ask_for_volumes(&mounts).await;
        mounts::tmpfs(&host, &mut warnings)?;
        self.leave_out_time_zone(&mut mounts, &mut warnings).await?;
        let links = host.links.as_deref().unwrap_or_default();
        let networks =
            self.choose_networks(&host.network_mode, links, networking_config.endpoints_config)?;
        if !sharing::is_shared(&host.network_mode)
            && networks.iter().all(|network| network.name == networks::NONE)
            && (host.publish_all_ports || !host.port_bindings.is_empty())
        {
            warnings.push(
                "Published ports have no effect, because the container has no network".into(),
            );
        }

        let is_taken = |name: &str| self.user_of_name(name).is_some();
        let name = match name.map(|name| name.strip_prefix('/').unwrap_or(name)) {
            None => self.new_name(is_taken),
            Some(name) => {
                self.check_name(name)?;
                name.into()
            }
        };

        let id = self.new_id();
        if config.hostname.is_empty() {
            config.hostname = short_id(&id).into();
        }
        if config.working_dir.is_empty() {
            config.working_dir = "/".into();
        }
        let mut new_volumes = Vec::new();
        let result = self.create_volumes(&mut mounts, &mut new_volumes);
        let result = match result {
            Ok(()) => self.keep_made_up(&config, &mounts, &new_volumes).await,
            failed => failed,
        };
        let definition = Definition {
            name,
            created: self.unique_time(),
            project: self.owner(),
            image: image.id().into(),
            config,
            host_config: host,
            mounts,
            networks,
            before: None,
        };
        let container = Container::new(id.clone(), definition, State::default());
        self.containers.borrow_mut().insert(id.clone(), container.clone());
        self.note_made(&id);

        let prepared = async {
            result?;
            self.unlocked_for(&container).await?;
            self.prepare(&container).await
        };
        let result = prepared.await;
        if let Err(error) = result {
            self.containers.borrow_mut().remove(&id);
            for volume in new_volumes {
                let _ = self.delete_volume(&volume).await;
            }
            return Err(error);
        }
        self.allow_named(&container);
        container.is_ready.set(true);
        self.emit_container(&container, "create", []);
        self.note_use_by(&container.definition());
        Ok(Response::json(201, &ContainerCreated { id, warnings }))
    }

    /// The host has no time zone, unless somebody gives it these files. Without them, the image has
    /// something better than an empty folder.
    async fn leave_out_time_zone(
        &self,
        mounts: &mut Vec<MountPoint>,
        warnings: &mut Vec<String>,
    ) -> Result<()> {
        for path in TIME_ZONE {
            let Some(at) = mounts.iter().position(|it| it.is_path && it.source() == path) else {
                continue;
            };
            match self.find_file(&self.own_files().await?, path).await {
                Err(error) if error.status == 404 => {
                    mounts.remove(at);
                    warnings.push(format!(
                        "{path} is not mounted, because there is no time zone to share. The \
                         container keeps the one of its image"
                    ));
                }
                found => drop(found?),
            }
        }
        Ok(())
    }

    /// Makes sure that everything is there that the container mounts by its path.
    async fn prepare_paths(&self, container: &Container<H>) -> Result<()> {
        for point in container.definition().mounts.iter().filter(|point| point.is_path) {
            let Mount::Volume { name, subpath, .. } = &point.mount else { continue };
            let place = match name == own::FILES {
                true => self.own_files().await?,
                false => Place::Volume(name.clone()),
            };
            let Some(path) = subpath else { continue };
            match (self.find_file(&place, path).await, point.if_missing) {
                (Err(error), IfMissing::CreateFolder) if error.status == 404 => {
                    self.create_folder(&place, path, 0o755).await?;
                }
                (Err(error), IfMissing::ExpectFile) if error.status == 404 => {
                    let folder = path.rsplit_once('/').map_or("", |(folder, _)| folder);
                    self.create_folder(&place, folder, 0o755).await?;
                    self.write_file(&place, path, stream::empty().boxed_local(), ORDINARY).await?;
                }
                (Ok((_, info)), IfMissing::ExpectFile) if info.is_folder() => {
                    let source = point.source();
                    return Err(ApiError::invalid(format!("{source} is a folder, not a file")));
                }
                (Err(error), _) if error.status == 404 => return Err(point.missing_source()),
                (found, _) => drop(found?),
            }
        }
        Ok(())
    }

    async fn prepare(&self, container: &Container<H>) -> Result<()> {
        self.prepare_paths(container).await?;
        let runtime = self.host.runtime();
        let spec = self.spec(container, Vec::new())?;
        runtime.create(&spec).await.map_err(|error| ApiError::internal(error.message()))?;
        if let Err(error) = self.save("container", &container.id, &*container.definition()) {
            let _ = runtime.remove(&container.id).await;
            return Err(error);
        }
        Ok(())
    }

    /// Whether a container can have this name from now on.
    pub(crate) fn check_name(&self, name: &str) -> Result<()> {
        if !names::is_name(name) {
            return Err(ApiError::invalid(format!(
                "Invalid container name ({name}), only [a-zA-Z0-9][a-zA-Z0-9_.-] are allowed, and at least two characters"
            )));
        }
        let Some(container) = self.user_of_name(name) else { return Ok(()) };
        let user = match self.sees(&container.definition().project) {
            true => format!("container \"{}\"", container.id),
            false => "another environment".into(),
        };
        Err(ApiError::conflict(format!(
            "Conflict. The container name \"/{name}\" is already in use by {user}. You have to remove (or rename) that container to be able to reuse that name."
        )))
    }

    /// The container that has a name, also if it is still being created.
    fn user_of_name(&self, name: &str) -> Option<Rc<Container<H>>> {
        self.containers.borrow().values().find(|it| it.name() == name).cloned()
    }

    /// The container's networks: the one in `NetworkMode`, and all in `EndpointsConfig`.
    fn choose_networks(
        &self,
        mode: &str,
        links: &[String],
        mut endpoints: BTreeMap<String, EndpointSettings>,
    ) -> Result<Vec<NetworkUse>> {
        if mode == "host" {
            return Err(ApiError::invalid(
                "HostConfig.NetworkMode is not supported: host would share a network with the PC",
            ));
        }
        if sharing::is_shared(mode) {
            return Ok(Vec::new());
        }
        let mut names: Vec<String> =
            endpoints.keys().filter(|name| *name != mode).cloned().collect();
        // A client that only names endpoints does not want the default network as well.
        if endpoints.is_empty() || endpoints.contains_key(mode) || mode != networks::DEFAULT {
            names.insert(0, mode.into());
        }
        let mut networks: Vec<NetworkUse> = Vec::new();
        for name in names {
            let known = if name == "default" { networks::DEFAULT } else { &name };
            let network = self.network(known)?;
            let settings = endpoints.remove(&name);
            let is_empty = settings.is_none();
            let mut settings = settings.unwrap_or_default();
            if name == mode && !links.is_empty() {
                // Clients say the same in both places.
                let all = settings.links.get_or_insert_default();
                all.extend(
                    links.iter().filter(|link| !all.contains(link)).cloned().collect::<Vec<_>>(),
                );
            }
            let place = network.place(settings).map_err(|error| {
                let message = format!("invalid config for network {name}: {}", error.message);
                ApiError { message, ..error }
            })?;
            match networks.iter_mut().find(|other| other.id == network.id) {
                // The same network by its name and by its ID.
                Some(other) if !is_empty => *other = place,
                Some(_) => {}
                None => networks.push(place),
            }
        }
        if networks.len() > 1 && networks.iter().any(|network| network.name == networks::NONE) {
            return Err(ApiError::invalid("The network none cannot be combined with others"));
        }
        Ok(networks)
    }

    /// What the containers in `HostConfig.VolumesFrom` have mounted.
    fn mounts_of_others(&self, host: &HostConfig) -> Result<Vec<MountPoint>> {
        let mut mounts = Vec::new();
        for entry in host.volumes_from.iter().flatten() {
            let (name, only_to_read) = mounts::parse_source(entry)?;
            let other = self.container(name).map_err(|error| ApiError::invalid(error.message))?;
            let definition = other.definition();
            mounts.extend(definition.mounts.iter().map(|point| point.for_another(only_to_read)));
        }
        Ok(mounts)
    }

    /// Passwords that nobody has chosen go with the data that begins with them. Older data has another
    /// one, and a wrong one would be worse than none.
    pub(crate) async fn keep_made_up(
        &self,
        config: &Config,
        mounts: &[MountPoint],
        new: &[String],
    ) -> Result<()> {
        let Some(names) = config.labels.get(MADE_UP) else { return Ok(()) };
        let names: Vec<_> = names.split(',').collect();
        let variables = config.env.iter().filter_map(|text| text.split_once('='));
        let made_up = variables.filter(|(name, _)| names.contains(name));
        let made_up = made_up.map(|(name, value)| (name.into(), value.into())).collect();
        for name in mounts.iter().filter_map(MountPoint::volume_name) {
            let is_possible = name != own::FILES && !self.is_shared(name);
            if is_possible && (new.iter().any(|it| it == name) || self.has_no_file(name).await) {
                self.keep_with_data(name, &made_up)?;
            }
        }
        Ok(())
    }

    /// Creates the volumes that do not exist yet, names the anonymous ones, and finds the images. Adds
    /// the names of the new volumes to `new`.
    fn create_volumes(&self, mounts: &mut [MountPoint], new: &mut Vec<String>) -> Result<()> {
        for point in mounts {
            let mut labels = std::mem::take(&mut point.labels);
            self.take_own_labels(&mut labels);
            let missing = point.missing_source();
            let source = point.source();
            if let Mount::Image { image, .. } = &mut point.mount {
                *image = self.image(image)?.id().into();
            }
            let Mount::Volume { name, target, read_only, .. } = &mut point.mount else { continue };
            if name == own::FILES {
                self.check_own_files(&source, target, *read_only)?;
            } else if self.limit().is_some() && self.is_shared(name) {
                if !*read_only {
                    let detail = format!("-v {name}:{target}");
                    return Err(self.not_for_projects(&format!("write to {name}"), &detail));
                }
            } else if point.is_path {
                self.volume(name).map_err(|_| missing)?;
            } else if point.anonymous && name.is_empty() {
                // If it has a name, it is from another container, which has created it.
                *name = self.create_anonymous_volume(labels)?;
                new.push(name.clone());
            } else if self.ensure_volume(name, labels)?.1 {
                new.push(name.clone());
            }
        }
        Ok(())
    }

    /// Everything that the runtime has to know about the container.
    fn spec(
        &self,
        container: &Container<H>,
        networks: Vec<NetworkConnection>,
    ) -> Result<ContainerSpec> {
        let definition = container.definition();
        let Definition { image, config, host_config: host, mounts, .. } = &*definition;
        let mut mounts: Vec<Mount> = mounts.iter().map(|point| point.mount.clone()).collect();
        for mount in &mut mounts {
            if let Mount::Volume { name, fake_owner, .. } = mount
                && self.uses_fake_owner(name)
            {
                *fake_owner = true;
            }
        }
        // Whoever works there is often not `root`, and what they may do is up to the project.
        if self.is_workplace(container) {
            for mount in &mut mounts {
                if let Mount::Api { open, .. } = mount {
                    *open = true;
                }
            }
        }
        mounts.extend(container.given.borrow().iter().cloned());
        mounts.extend(self.ssh_agent(container));
        mounts.extend(mounts::tmpfs(host, &mut Vec::new())?);
        mounts.sort_by(|a, b| a.target().cmp(b.target()));
        let [height, width] = [host.console_size.0, host.console_size.1];
        Ok(ContainerSpec {
            id: container.id.clone(),
            image: image.clone(),
            program: Program {
                args: self.arguments_of(container, &config.command()),
                env: self.environment_of(container, &[], config.tty),
                working_dir: config.working_dir.clone(),
                user: config.user.clone(),
                groups: host.group_add.clone().unwrap_or_default(),
                terminal: config.tty.then_some(TerminalSize { width, height }),
                input: config.open_stdin,
                git_hosts: self.git_hosts(container),
            },
            hostname: config.hostname.clone(),
            domainname: config.domainname.clone(),
            files: match self.network_owner(container) {
                Some(owner) => self.provided_files(&owner, &self.connections_of(&owner)),
                None => self.provided_files(container, &networks),
            },
            mounts,
            networks,
            network_of: definition.network_owner().map(Into::into),
            ports: container.ports.borrow().clone(),
            open_ports: host.open_ports,
            // The own terminal has the person's home folder and logins. A small server that they start there, in the
            // wrong folder, must not show those to every program on the PC. So it sees ports, and opens none.
            sees_ports: host.open_ports || self.is_own_terminal(container),
            asks_for_ports: definition.project.is_some(),
            project: definition.project.clone(),
            limits: config::limits(host),
            shm_size: host.shm_size as u64,
            sysctls: host.sysctls.clone(),
            init: host.init.unwrap_or(false),
            read_only: host.readonly_rootfs,
            ulimits: config::ulimits(host),
            capabilities: security::capabilities(host)?,
            no_new_privileges: security::no_new_privileges(host),
            last_pid: last_pid(self.now()),
        })
    }

    /// Files of a project and Cauldron's own caches belong to whoever looks, so containers with
    /// different users can share them without `chown`. Service data volumes stay as in Docker.
    fn uses_fake_owner(&self, name: &str) -> bool {
        let volume = self.volumes.borrow().get(name).cloned();
        volume.is_some_and(|volume| {
            volume.definition.labels.contains_key(CACHE)
                || self.project_with_files(&volume).is_some()
        })
    }

    /// The files that wci puts over the image's own.
    fn provided_files(
        &self,
        container: &Container<H>,
        networks: &[NetworkConnection],
    ) -> Vec<ProvidedFile> {
        let definition = container.definition();
        let Config { hostname, domainname, .. } = &definition.config;
        let mut hosts = String::from(
            "127.0.0.1\tlocalhost\n\
             ::1\tlocalhost ip6-localhost ip6-loopback\n\
             fe00::\tip6-localnet\n\
             ff00::\tip6-mcastprefix\n\
             ff02::1\tip6-allnodes\n\
             ff02::2\tip6-allrouters\n",
        );
        for entry in definition.host_config.extra_hosts.iter().flatten() {
            let Ok((name, address)) = config::parse_extra_host(entry) else { continue };
            hosts += &format!("{}\t{name}\n", address_of_host(address));
        }
        let own_name = if domainname.is_empty() {
            hostname.clone()
        } else {
            format!("{hostname}.{domainname} {hostname}")
        };
        for network in networks {
            hosts += &format!("{}\t{own_name}\n", network.address);
        }
        let file = |path: &str, text| ProvidedFile { path: path.into(), text };
        // In the order in which Docker mounts them.
        vec![
            file("/etc/resolv.conf", resolv_conf(&definition.host_config)),
            file("/etc/hostname", format!("{hostname}\n")),
            file("/etc/hosts", hosts),
        ]
    }

    // --- Start

    /// Starts a container because a client wants it.
    pub(crate) async fn start(&self, container: &Rc<Container<H>>) -> Result<Changed> {
        let lock = container.lock.lock().await;
        self.start_locked(container, lock).await
    }

    pub(crate) async fn start_locked(
        &self,
        container: &Rc<Container<H>>,
        _lock: futures::lock::MutexGuard<'_, ()>,
    ) -> Result<Changed> {
        match container.phase() {
            Phase::Running | Phase::Restarting => return Ok(Changed::No),
            Phase::Paused => {
                return Err(ApiError::conflict(
                    "cannot start a paused container, try unpause instead",
                ));
            }
            Phase::Removing => {
                return Err(ApiError::conflict(
                    "container is marked for removal and cannot be started",
                ));
            }
            Phase::Created | Phase::Exited | Phase::Dead => {}
        }
        {
            let mut state = container.state.borrow_mut();
            state.stopped_by_user = false;
            state.stopped_from = None;
            state.restarts = 0;
        }
        container.delay.set(Duration::ZERO);
        self.launch(container).await?;
        Ok(Changed::Yes)
    }

    /// Starts the main program. The caller holds the container's lock.
    ///
    /// This needs a lot of memory, and whoever waits for it would need as much of the stack. So it has a
    /// place of its own.
    fn launch<'a>(&'a self, container: &'a Rc<Container<H>>) -> LocalBoxFuture<'a, Result<()>> {
        Box::pin(self.launch_here(container))
    }

    async fn launch_here(&self, container: &Rc<Container<H>>) -> Result<()> {
        let starting = self.begin(container, Doing::Starting);
        self.note_try(container);
        let started = async {
            self.check_start(&container.definition())?;
            self.unlocked_for(container).await?;
            container.log.open(self.host.storage()).await.map_err(ApiError::from)?;
            self.complete_image(container).await?;
            self.check_network_owner(container)?;
            // They can be gone since the last time.
            self.prepare_paths(container).await?;
            // Only the machine finds out which ports programs on the PC have.
            let mut taken = BTreeMap::new();
            *container.given.borrow_mut() = self.given_files(container).await?;
            loop {
                let networks = self.join_networks(container, &taken)?;
                let spec = self.spec(container, networks)?;
                let error = match self.host.runtime().start(&spec).await {
                    Ok(process) => return Ok(process),
                    Err(error) => error,
                };
                self.leave_networks(container);
                match error {
                    RuntimeError::PortInUse { port, message } if taken.len() < MOST_ATTEMPTS => {
                        taken.insert(port, message);
                    }
                    _ => {
                        if let Some(code) = exit_code_of(&error) {
                            container.state.borrow_mut().exit_code = code;
                        }
                        return Err(self.without_image(container).unwrap_or(start_error(&error)));
                    }
                }
            }
        };
        let process = match started.await {
            Ok(process) => Rc::new(Running::new(process, 0)),
            Err(error) => {
                drop(starting);
                self.failed_to_start(container, &error.message);
                return Err(error);
            }
        };

        let definition = container.definition();
        self.note_use_by(&definition);
        {
            let health_check = definition.config.healthcheck.as_ref();
            let mut state = container.state.borrow_mut();
            state.phase = Phase::Running;
            state.pid = process.pid();
            state.exit_code = 0;
            state.out_of_memory = false;
            state.memory_limit = false;
            state.error.clear();
            state.is_restarting = false;
            // The next start can share a clock tick with the previous exit. Their logs must not overlap.
            state.started = self.now().max(Time(state.finished.0.saturating_add(1)));
            state.health = match state.health.take() {
                _ if !health_check.is_some_and(|check| check.is_active()) => None,
                last => Some(health::starting_again(last)),
            };
        }
        container.log.start_run();
        *container.process.borrow_mut() = Some(process.clone());
        drop(starting);
        self.save_state(container);
        container.changed.notify();

        for point in &definition.mounts {
            let Some(name) = point.volume_name() else { continue };
            let (target, read_only) = (point.mount.target(), point.mount.is_read_only());
            let attributes = [
                ("container".into(), container.id.clone()),
                ("destination".into(), target.into()),
                ("driver".into(), "local".into()),
                ("propagation".into(), String::new()),
                ("read/write".into(), (!read_only).to_string()),
            ];
            self.emit(&definition.project, "volume", "mount", name, attributes);
        }
        for network in self.networks_of(container) {
            self.emit_network("connect", &network, &container.id);
        }
        self.emit_container(container, "start", []);

        self.supervise_in_background(container, process);
        self.forget_before_in_background(container);
        self.check_health_in_background(container);
        Ok(())
    }

    /// The same for all images, when nobody can have looked into a container yet. The browser does not
    /// replace a file that is open. If this does not work, the start of a container tries it again.
    pub(crate) async fn complete_images(&self) {
        const PATIENCE: Duration = Duration::from_secs(30);
        let images = self.images.borrow().clone();
        let damaged = images.iter().filter(|image| image.image.is_damaged);
        let complete = async {
            for image in damaged {
                if let Err(error) = self.host.images().complete(&image.image.id).await {
                    let why = error.message();
                    self.host.warn(&format!("A part of an image is damaged and stays so: {why}"));
                }
            }
        };
        select(pin!(complete), pin!(crate::host::Clock::sleep(self.host.clock(), PATIENCE))).await;
    }

    /// Downloads the parts of the image that the browser has lost. Otherwise the programs in the container
    /// would fail in ways that nobody understands.
    async fn complete_image(&self, container: &Container<H>) -> Result<()> {
        let definition = container.definition();
        let is_damaged =
            |image: &Rc<StoredImage>| image.image.id == definition.image && image.image.is_damaged;
        if !self.images.borrow().iter().any(is_damaged) {
            return Ok(());
        }
        self.host.images().complete(&definition.image).await.map_err(|error| {
            ApiError::internal(format!(
                "A part of the image {} is damaged, and it cannot be downloaded again: {}. The \
                 container and its volumes still have all of their own files",
                definition.config.image,
                error.message()
            ))
        })
    }

    /// The image store keeps every image that a container uses. So it can only be gone if the browser has
    /// lost a part of it.
    fn without_image(&self, container: &Container<H>) -> Option<ApiError> {
        let definition = container.definition();
        let is_there = |image: &Rc<StoredImage>| image.image.id == definition.image;
        if self.images.borrow().iter().any(is_there) {
            return None;
        }
        let name = &definition.config.image;
        Some(ApiError::conflict(format!(
            "The image {name} was damaged, so it has to come from the registry once more: docker pull \
             {name}. The container and its volumes still have all of their own files"
        )))
    }

    /// As in Docker, the container keeps its phase, and shows why it did not start.
    fn failed_to_start(&self, container: &Rc<Container<H>>, message: &str) {
        {
            let mut state = container.state.borrow_mut();
            state.error = message.into();
            state.is_restarting = false;
            if state.exit_code == 0 {
                state.exit_code = 128;
            }
            if state.phase == Phase::Restarting {
                state.phase = Phase::Exited;
            }
        }
        self.save_state(container);
        container.changed.notify();
        if container.definition().host_config.auto_remove {
            self.remove_in_background(container);
        }
    }

    pub(crate) fn networks_of(&self, container: &Container<H>) -> Vec<Rc<networks::Network>> {
        let networks = self.networks.borrow();
        (networks.values()).filter(|network| network.has(&container.id)).cloned().collect()
    }

    // --- Running

    pub(crate) fn supervise_in_background(
        &self,
        container: &Rc<Container<H>>,
        process: Rc<ProcessOf<H>>,
    ) {
        let (engine, container) = (self.for_itself(), container.clone());
        self.spawn(async move { engine.supervise(&container, &process).await });
    }

    /// Looks after a container while it runs.
    async fn supervise(&self, container: &Rc<Container<H>>, process: &ProcessOf<H>) {
        let to_log = async |output: Output| {
            let end = output.at.saturating_add(output.data.len() as u64);
            // Persist log bytes and advance `received` synchronously together before any `.await`
            // so a checkpoint boundary can never observe a split between log output and offset.
            let time = self.now().max(container.state.borrow().started);
            let result = container.log.append(time, output.stream, &output.data);
            process.has_received(end);
            if result.is_err() {
                self.host.warn(&format!("The log of {} only stays in memory", container.name()));
                self.warn_if_failed(result);
            }
            // A program that somebody has killed does not wait any more, whoever is attached. What it has
            // left is much less than the log keeps.
            select(pin!(container.log.has_room()), pin!(process.exit())).await;
        };
        let exit = self.run_to_end(process, to_log).await;
        // The other programs in the container end together with this one. Clients should hear about
        // them first.
        self.within(LAST_OUTPUT, self.execs_finished(container)).await;
        self.ended(container, exit);
    }

    /// Passes on the output of a program until it has ended, and returns how it ended.
    pub(crate) async fn run_to_end(
        &self,
        process: &ProcessOf<H>,
        mut on_output: impl AsyncFnMut(Output),
    ) -> Exit {
        let mut exit = pin!(process.exit());
        let mut result = None;
        let mut patience = LAST_OUTPUT;
        loop {
            let mut output = pin!(process.output());
            let piece = if result.is_none() {
                match select(output.as_mut(), exit.as_mut()).await {
                    Either::Left((piece, _)) => Some(piece),
                    Either::Right((code, _)) => {
                        result = Some(code);
                        None
                    }
                }
            } else {
                None
            };
            let piece = match piece {
                Some(piece) => piece,
                // The program has ended, but the output is still open.
                None => {
                    let before = self.now();
                    let piece = self.within(patience, output).await;
                    patience = patience.saturating_sub(self.now().since(before));
                    piece.flatten()
                }
            };
            match (piece, result) {
                (Some(piece), _) => {
                    let end = piece.at.saturating_add(piece.data.len() as u64);
                    on_output(piece).await;
                    process.has_received(end);
                }
                (None, Some(result)) => return result,
                (None, None) => return exit.await,
            }
        }
    }

    /// The main program has ended. Everything here happens in one go, so clients never see a state
    /// in between.
    pub(crate) fn ended(&self, container: &Rc<Container<H>>, exit: Exit) {
        let now = self.now();
        let definition = container.definition();
        let policy = &definition.host_config.restart_policy;
        let (restarts, ran_for) = {
            let mut state = container.state.borrow_mut();
            let restarts = !exit.is_lost
                && !state.stopped_by_user
                && applies(policy, exit.code, state.restarts);
            let now = now.max(state.started);
            let ran_for = now.since(state.started);
            state.finish(exit, now, if restarts { Phase::Restarting } else { Phase::Exited });
            state.restarts += u32::from(restarts);
            (restarts, ran_for)
        };
        if exit.code == 0 && !exit.is_lost && !container.state.borrow().stopped_by_user {
            self.forget_before(container);
        }
        container.process.borrow_mut().take();
        let networks = self.leave_networks(container);
        container.log.finish_run();
        container.exits.set(container.exits.get() + 1);
        container.next_stop.take().set(Some(exit.code));
        self.save_state(container);

        for network in networks {
            self.emit_network("disconnect", &network, &container.id);
        }
        for volume in definition.mounts.iter().filter_map(MountPoint::volume_name) {
            let attributes =
                [("container".into(), container.id.clone()), ("driver".into(), "local".into())];
            self.emit(&definition.project, "volume", "unmount", volume, attributes);
        }
        let mut attributes = vec![
            ("execDuration".into(), ran_for.as_secs().to_string()),
            ("exitCode".into(), exit.code.to_string()),
        ];
        if exit.out_of_memory {
            self.emit_container(container, "oom", []);
        }
        if restarts {
            attributes.push(("restarting".into(), "true".into()));
        }
        self.emit_container(container, "die", attributes);
        self.note_use_by(&definition);
        container.changed.notify();

        if restarts {
            container.delay.set(next_delay(container.delay.get(), ran_for));
            self.restart_in_background(container);
        } else if definition.host_config.auto_remove && !container.state.borrow().is_restarting {
            self.remove_in_background(container);
        }
    }

    /// Starts a container again after a while, unless somebody stops it before that.
    fn restart_in_background(&self, container: &Rc<Container<H>>) {
        let (engine, container) = (self.clone(), container.clone());
        self.spawn(async move {
            let stopped =
                container.changed.until(|| (container.phase() != Phase::Restarting).then_some(()));
            if engine.within(container.delay.get(), stopped).await.is_some() {
                return;
            }
            let _lock = container.lock.lock().await;
            if container.phase() == Phase::Restarting {
                // If this fails, the container shows why.
                let _ = engine.launch(&container).await;
            }
        });
    }

    // --- Stop

    /// Stops a container: first with a signal, and with `SIGKILL` if that takes too long.
    /// `timeout` is in seconds, and a negative one means forever.
    pub(crate) async fn stop(
        &self,
        container: &Rc<Container<H>>,
        signal: Option<u8>,
        timeout: Option<i64>,
    ) -> Result<Changed> {
        container.settled().await;
        if !container.phase().is_active() {
            return Ok(Changed::No);
        }
        // Docker overlooks this if the client chooses another signal than the container's own. Then
        // its restart policy starts a container again that somebody has just stopped.
        self.note_stop(container);
        let stopping = self.begin(container, Doing::Stopping);
        if !self.cancel_restart(container) {
            let definition = container.definition();
            let config = &definition.config;
            let signal = signal.unwrap_or(config::stop_signal(config));
            let timeout = timeout.or(config.stop_timeout).unwrap_or(STOP_TIMEOUT);
            let exited = container.exit_after(container.exits.get());
            self.send_signal(container, signal).await;
            match u64::try_from(timeout) {
                Err(_) => exited.await,
                Ok(seconds) => {
                    if self.within(Duration::from_secs(seconds), exited).await.is_none() {
                        self.kill_and_wait(container).await?;
                    }
                }
            }
        }
        drop(stopping);
        self.emit_container(container, "stop", []);
        Ok(Changed::Yes)
    }

    /// The container is `doing` this until the answer is dropped. A restart also stops and starts it, and is still a
    /// restart. Then there is no answer.
    fn begin(&self, container: &Rc<Container<H>>, doing: Doing) -> Option<Undertaking<H>> {
        if container.doing.get().is_some() {
            return None;
        }
        container.doing.set(Some(doing));
        self.emit_doing(container);
        Some(Undertaking { engine: self.clone(), container: container.clone() })
    }

    pub(crate) fn emit_doing(&self, container: &Container<H>) {
        self.emit(&container.definition().project, events::OWN, "doing", &container.id, []);
    }

    /// Somebody wants the container to stop. This says who.
    fn note_stop(&self, container: &Container<H>) {
        let from = self.asker().container.as_ref();
        let from = from.and_then(|id| Some(self.containers.borrow().get(id)?.name().to_string()));
        let mut state = container.state.borrow_mut();
        (state.stopped_by_user, state.stopped_from) = (true, from);
    }

    /// If the container waits for its next start, it now stays as it is. Returns whether it did.
    fn cancel_restart(&self, container: &Container<H>) -> bool {
        if container.phase() != Phase::Restarting {
            return false;
        }
        container.state.borrow_mut().phase = Phase::Exited;
        container.next_stop.take().set(Some(container.state.borrow().exit_code));
        self.save_state(container);
        container.changed.notify();
        true
    }

    async fn send_signal(&self, container: &Container<H>, signal: u8) {
        let process = container.process.borrow().clone();
        if let Some(process) = process {
            process.signal(signal).await;
            self.emit_container(container, "kill", [("signal".into(), signal.to_string())]);
        }
        // A paused program cannot end. As in Docker, it goes on if it should stop.
        if container.phase() == Phase::Paused
            && container.is_stopped_by(signal)
            && let Err(error) = self.resume(container).await
        {
            self.host.warn(&error.message);
        }
    }

    async fn kill_and_wait(&self, container: &Container<H>) -> Result<()> {
        if !matches!(container.phase(), Phase::Running | Phase::Paused) {
            return Ok(());
        }
        let exited = container.exit_after(container.exits.get());
        self.send_signal(container, signals::KILL).await;
        self.within(KILL_TIMEOUT, exited).await.ok_or_else(|| {
            ApiError::internal(format!("container {} does not react to SIGKILL", container.id))
        })
    }

    pub(crate) async fn restart(
        &self,
        container: &Rc<Container<H>>,
        signal: Option<u8>,
        timeout: Option<i64>,
    ) -> Result<()> {
        container.state.borrow_mut().is_restarting = true;
        let restarting = self.begin(container, Doing::Restarting);
        let result = async {
            self.stop(container, signal, timeout).await?;
            self.start(container).await
        };
        let result = result.await;
        container.state.borrow_mut().is_restarting = false;
        drop(restarting);
        result?;
        self.emit_container(container, "restart", []);
        Ok(())
    }

    pub(crate) async fn kill(&self, container: &Rc<Container<H>>, signal: u8) -> Result<()> {
        container.settled().await;
        if !container.phase().is_active() {
            let id = &container.id;
            return Err(ApiError::conflict(format!(
                "cannot kill container: {}: container {id} is not running",
                container.name()
            )));
        }
        if container.is_stopped_by(signal) {
            self.note_stop(container);
        }
        if signal == signals::KILL {
            if !self.cancel_restart(container) {
                self.kill_and_wait(container).await?;
            }
        } else if !container.is_stopped_by(signal) || !self.cancel_restart(container) {
            self.send_signal(container, signal).await;
        }
        Ok(())
    }

    // --- Wait

    /// Answers when the container has stopped. The status arrives right away, so that a client
    /// knows from when on it cannot miss anything.
    pub(crate) fn wait(&self, container: Rc<Container<H>>, query: &Query) -> Result<Response> {
        // The number of the exit to wait for, or `None` to wait until the container is gone.
        let exits = container.exits.get();
        let condition = query.text("condition").unwrap_or("not-running");
        let stop = (condition == "not-running").then(|| container.next_stop.borrow().clone());
        let exit = match condition {
            "not-running" if !container.phase().is_active() => Some(exits),
            "not-running" | "next-exit" => Some(exits + 1),
            "removed" => None,
            other => return Err(ApiError::invalid(format!("invalid condition: \"{other}\""))),
        };
        // Those from before are not news.
        let problems = container.removal_problems.borrow().len();
        let engine = self.clone();
        let answer = async move {
            let is_done = || {
                if let Some(code) = stop.as_ref().and_then(|stop| stop.get()) {
                    return Some((code, String::new()));
                }
                let state = container.state.borrow();
                // As in Docker, the error is over when the container is gone. The client that has
                // started it knows the error already.
                if !engine.containers.borrow().contains_key(&container.id) {
                    return Some((state.exit_code, String::new()));
                }
                if exit.is_some_and(|exit| container.exits.get() >= exit)
                    || (stop.is_some() && !state.phase.is_active())
                {
                    return Some((state.exit_code, state.error.clone()));
                }
                // Without this, `docker run --rm` would wait for ever.
                let problem = container.removal_problems.borrow().get(problems).cloned();
                problem.filter(|_| exit.is_none()).map(|message| (state.exit_code, message))
            };
            let (status_code, message) = container.changed.until(is_done).await;
            let answer = WaitResult {
                status_code,
                error: Some(message)
                    .filter(|it| !it.is_empty())
                    .map(|message| WaitError { message }),
            };
            Ok(json_line(&answer))
        };
        Ok(Response::stream(200, crate::api::JSON, stream::once(answer).boxed_local()))
    }

    // --- Remove

    pub(crate) async fn remove(
        &self,
        container: &Rc<Container<H>>,
        force: bool,
        with_volumes: bool,
    ) -> Result<()> {
        if container.is_being_removed.replace(true) {
            return Err(ApiError::conflict(format!(
                "removal of container {} is already in progress",
                container.id
            )));
        }
        let result = self.remove_if_allowed(container, force, with_volumes).await;
        if result.is_err() {
            container.is_being_removed.set(false);
        }
        result
    }

    async fn remove_if_allowed(
        &self,
        container: &Rc<Container<H>>,
        force: bool,
        with_volumes: bool,
    ) -> Result<()> {
        container.settled().await;
        let phase = container.phase();
        if phase.is_active() {
            if !force {
                let why = match phase {
                    Phase::Paused => "paused and must be unpaused first".into(),
                    _ => format!(
                        "{}: stop the container before removing or force remove",
                        phase.name()
                    ),
                };
                return Err(ApiError::conflict(format!(
                    "cannot remove container \"{}\": container is {why}",
                    container.name()
                )));
            }
            self.note_stop(container);
            if !self.cancel_restart(container) {
                self.kill_and_wait(container).await?;
            }
        }

        let _lock = container.lock.lock().await;
        let phase = std::mem::replace(&mut container.state.borrow_mut().phase, Phase::Removing);
        // If Chrome is killed from here on, the engine finishes this when it starts again.
        self.save_state(container);
        if let Err(error) = self.host.runtime().remove(&container.id).await {
            container.state.borrow_mut().phase = phase;
            self.save_state(container);
            let problem =
                format!("cannot remove container \"{}\": {}", container.name(), error.message());
            container.removal_problems.borrow_mut().push(problem.clone());
            container.changed.notify();
            return Err(ApiError::internal(problem));
        }
        self.warn_if_failed(container.log.delete(self.host.storage()).await);
        self.forget("container", &container.id);
        self.forget("state", &container.id);
        self.containers.borrow_mut().remove(&container.id);
        self.execs.borrow_mut().retain(|_, exec| exec.container.id != container.id);
        self.terminals.add();
        // Without a project, it could have some of its own.
        self.forget_permissions(&container.id);

        if with_volumes {
            for point in container.definition().mounts.iter().filter(|point| point.anonymous) {
                let name = point.volume_name().unwrap_or_default();
                // Another container can use it by its name.
                if self.users_of_volume(name).is_empty() && !self.has_files_of_project(name) {
                    let _ = self.delete_volume(name).await;
                }
            }
        }
        self.emit_container(container, "destroy", []);
        container.changed.notify();
        Ok(())
    }

    /// For automatic removal. This includes the container's anonymous volumes, as in Docker.
    pub(crate) fn remove_in_background(&self, container: &Rc<Container<H>>) {
        let (engine, container) = (self.for_itself(), container.clone());
        self.spawn(async move {
            // It is not an error if a client removes it at the same time.
            if let Err(error) = engine.remove(&container, true, true).await
                && error.status != 409
            {
                engine.host.warn(&error.message);
            }
        });
    }

    /// Chrome was killed while the container was being removed.
    pub(crate) async fn finish_removal(&self, container: &Rc<Container<H>>) {
        if let Err(error) = self.remove(container, true, false).await {
            self.host.warn(&error.message);
        }
    }

    // --- Events

    pub(crate) fn emit_container(
        &self,
        container: &Container<H>,
        action: impl Into<String>,
        extra: impl IntoIterator<Item = (String, String)>,
    ) {
        let definition = container.definition();
        let mut attributes = self.labels_of(&definition).into_owned();
        attributes.insert("image".into(), definition.config.image.clone());
        attributes.insert("name".into(), definition.name.clone());
        attributes.extend(extra);
        self.emit(&definition.project, "container", action, &container.id, attributes);
    }
}

/// `None` stands for this PC, as in `parse_extra_host`.
pub(crate) fn address_of_host(address: Option<IpAddr>) -> String {
    address.map_or_else(|| THIS_PC.into(), |address| address.to_string())
}

/// `/etc/resolv.conf`.
pub(crate) fn resolv_conf(host: &HostConfig) -> String {
    let words = |list: &Option<Vec<String>>| list.clone().unwrap_or_default();
    let mut search = words(&host.dns_search);
    search.retain(|domain| domain != ".");
    let mut options = words(&host.dns_options);
    // As in Docker, so that programs look up `db` as it is.
    if !options.iter().any(|option| option.starts_with("ndots:")) {
        options.push("ndots:0".into());
    }
    let search = match search.is_empty() {
        true => String::new(),
        false => format!("search {}\n", search.join(" ")),
    };
    format!("nameserver {RESOLVER}\n{search}options {}\n", options.join(" "))
}

/// The complete environment of a program: Docker's defaults, the container's own variables, and
/// `extra` ones that win over those.
/// The variables of a program. What comes last counts.
pub(crate) fn environment<'a>(
    hostname: &str,
    all: impl IntoIterator<Item = &'a String>,
    has_terminal: bool,
) -> Vec<String> {
    let mut entries = vec![DEFAULT_PATH.to_owned(), format!("HOSTNAME={hostname}")];
    if has_terminal {
        entries.push("TERM=xterm".into());
    }
    for entry in all {
        let name = config::variable(entry);
        entries.retain(|other| config::variable(other) != name);
        // As in Docker, a name without a value removes the variable.
        if entry.contains('=') {
            entries.push(entry.clone());
        }
    }
    entries
}

/// The exit code of a program that could not start, as in a shell. `None` if it was not the
/// program's fault.
pub(crate) fn exit_code_of(error: &RuntimeError) -> Option<i32> {
    match error {
        RuntimeError::ProgramNotFound(_) => Some(127),
        RuntimeError::CannotRun(_) => Some(126),
        _ => None,
    }
}

/// If the program cannot run, that is the client's mistake. Anything else is ours.
pub(crate) fn start_error(error: &RuntimeError) -> ApiError {
    let status = if exit_code_of(error).is_some() { 400 } else { 500 };
    ApiError { status, message: error.message() }
}
