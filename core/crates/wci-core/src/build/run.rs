//! `RUN`: starts a program in a container that nobody else sees, and keeps what it has changed.

use super::cache::Content as Kept;
use super::files::{Files, digest, join, parent};
use super::layer::{Changes, Layer};
use super::steps::Snapshot;
use super::{Build, Failure, Thing};
use crate::api::{ApiError, Result};
use crate::host::{
    self, Bytes, ContainerSpec, Limits, Mount, NetworkConnection, Place, Process, Program,
    ProvidedFile, Runtime,
};
use crate::tar::{self, Entry, Kind, Reader};
use crate::{Host, Time, config, lifecycle, networks, security};
use futures::future::{Either, select};
use futures::stream::{self, StreamExt};
use std::collections::{BTreeMap, BTreeSet};
use std::pin::pin;
use std::rc::Rc;
use wci_api::build::NO_ROOM;
use wci_api::containers::HostConfig;
use wci_dockerfile::go::clean;
use wci_dockerfile::instruction::Network;
use wci_dockerfile::mode::Mode;
use wci_dockerfile::mount::Sharing;
use wci_dockerfile::plan::{Content, RunAction, RunMount, Source, State};

/// How BuildKit calls the container.
const HOSTNAME: &str = "buildkitsandbox";
/// Like the default of `docker run`, in bytes.
const SHARED_MEMORY: u64 = 64 << 20;
const KILL: u8 = 9;
/// What is mounted is called this in its volume. It can be a folder or a file.
const TOP: &str = "x";
/// What the machine mounts in every container.
const ALWAYS_MOUNTED: [&str; 6] =
    ["/dev", "/proc", "/sys", "/etc/hosts", "/etc/hostname", "/etc/resolv.conf"];

/// What a program finds besides the files of the image.
#[derive(Default)]
struct Extras {
    mounts: Vec<Mount>,
    environment: Vec<String>,
    /// The records of cache mounts, which are in use until the program has ended.
    held: Vec<String>,
}

/// What a cache mount is like at the beginning.
struct Start<'a> {
    files: Option<&'a (Source, String)>,
    owner: (u32, u32),
    mode: u32,
}

impl<H: Host> Build<H> {
    /// Runs the program, and returns the layer with its changes.
    pub(super) async fn run(
        self: &Rc<Self>,
        state: State,
        run: &RunAction,
        before: &Snapshot<H>,
    ) -> Result<host::Layer, Failure> {
        if !self.engine.can_run(&run.platform.architecture) {
            return Err(ApiError::unsupported(format!(
                "wci can only run programs for {} here, and this step is for {}",
                self.engine.machine.platforms.join(" and "),
                run.platform
            ))
            .into());
        }
        let mut extras = Extras::default();
        let result = self.run_with(state, run, before, &mut extras).await;
        for record in extras.held {
            self.engine.cache.release(&record);
        }
        result
    }

    async fn run_with(
        self: &Rc<Self>,
        state: State,
        run: &RunAction,
        before: &Snapshot<H>,
        extras: &mut Extras,
    ) -> Result<host::Layer, Failure> {
        for mount in &run.mounts {
            self.mount(mount, run, extras).await?;
        }
        if let Some((path, text)) = &run.script {
            let entry = Entry { mode: 0o755, ..Entry::default() };
            self.mount_file(path, entry, text.as_bytes(), extras).await?;
        }
        // A mount inside another one comes later.
        extras.mounts.sort_by(|a, b| a.target().cmp(b.target()));
        let image = self.image_of(before).await?;

        let id = self.engine.new_id();
        let network = match run.network {
            // There is no network of the PC to share. The usual one leads outside, too.
            Network::Default | Network::Host if self.order.has_network => {
                Some(self.join_network(&id)?)
            }
            _ => None,
        };
        let mut environment = run.environment.clone();
        environment.extend(self.plan.proxies.iter().cloned());
        environment.append(&mut extras.environment);
        let spec = ContainerSpec {
            id: id.clone(),
            image,
            program: Program {
                args: run.arguments.clone(),
                env: environment,
                working_dir: run.folder.clone(),
                user: run.user.clone(),
                groups: Vec::new(),
                terminal: None,
                input: false,
                git_hosts: Vec::new(),
            },
            hostname: HOSTNAME.into(),
            domainname: String::new(),
            files: self.provided_files(),
            mounts: std::mem::take(&mut extras.mounts),
            networks: network.into_iter().collect(),
            network_of: None,
            ports: Vec::new(),
            open_ports: false,
            sees_ports: false,
            asks_for_ports: self.engine.owner().is_some(),
            project: None,
            limits: Limits::default(),
            shm_size: self.order.shm_size.unwrap_or(SHARED_MEMORY),
            init: false,
            read_only: false,
            ulimits: Vec::new(),
            sysctls: BTreeMap::new(),
            capabilities: security::USUAL,
            no_new_privileges: false,
            last_pid: 0,
        };
        let project = self.engine.asker().project.clone();
        self.engine.building.borrow_mut().insert(id.clone(), project);
        let result = self.run_container(state, run, &spec).await;
        self.engine.building.borrow_mut().remove(&id);
        self.leave_network(&id);
        result
    }

    async fn run_container(
        &self,
        state: State,
        run: &RunAction,
        spec: &ContainerSpec,
    ) -> Result<host::Layer, Failure> {
        let engine = &self.engine;
        let runtime = engine.host.runtime();
        let container = Thing::Container(spec.id.clone());
        self.temporary.note(container.clone())?;
        // Create without mounts so `stubs()` inspects the bare image rootfs before `start()`
        // creates mountpoint stubs for `spec.mounts`.
        let bare = ContainerSpec { mounts: Vec::new(), ..spec.clone() };
        runtime.create(&bare).await.map_err(ApiError::from)?;
        let stubs = self.stubs(spec).await?;
        self.stop.check()?;
        self.output.running(state, &spec.id);
        let command = run.arguments.join(" ");
        let process = crate::running::Running::new(
            runtime.start(spec).await.map_err(|error| {
                let message = format!("process \"{command}\" did not start: {}", error.message());
                let code = lifecycle::exit_code_of(&error);
                Failure { message, code, ..lifecycle::start_error(&error).into() }
            })?,
            0,
        );

        let ends = engine.run_to_end(&process, async |output| {
            self.output.log(state, output.stream, &output.data, engine.now());
        });
        let stops = async {
            self.stop.wait().await;
            process.signal(KILL).await;
            futures::future::pending::<()>().await;
        };
        let exit = match select(pin!(ends), pin!(stops)).await {
            Either::Left((exit, _)) => exit,
            Either::Right(_) => unreachable!("it waits forever"),
        };
        self.stop.check()?;
        if exit.code != 0 {
            let why = if exit.out_of_memory {
                ": it needed too much memory".into()
            } else if self.engine.has_lost_room().await {
                // A shell only says 127 then, as if a program were missing.
                format!(": {NO_ROOM}")
            } else {
                String::new()
            };
            let message = format!(
                "process \"{command}\" did not complete successfully: exit code: {}{why}",
                exit.code
            );
            return Err(Failure { message, code: Some(exit.code), ..Failure::default() });
        }
        let changes = runtime.read_layer(&spec.id).await.map_err(ApiError::from)?;
        let layer = self.add_layer(without_stubs(changes, stubs)).await?;
        self.temporary.remove(&container).await;
        Ok(layer)
    }

    // --- Networks

    /// Takes an address in the default network.
    fn join_network(&self, container: &str) -> Result<NetworkConnection> {
        let network = self.engine.network(networks::DEFAULT)?;
        let endpoint = self.engine.find_any_place(&network)?;
        let connection = network.connection(&endpoint);
        network.endpoints.borrow_mut().insert(container.into(), endpoint);
        connection.ok_or_else(|| ApiError::internal("the default network has no addresses"))
    }

    fn leave_network(&self, container: &str) {
        if let Ok(network) = self.engine.network(networks::DEFAULT) {
            network.endpoints.borrow_mut().remove(container);
        }
    }

    fn provided_files(&self) -> Vec<ProvidedFile> {
        let mut hosts = String::from(
            "127.0.0.1\tlocalhost buildkitsandbox\n::1\tlocalhost ip6-localhost ip6-loopback\n",
        );
        for entry in &self.order.extra_hosts {
            let Ok((name, address)) = config::parse_extra_host(entry) else { continue };
            hosts += &format!("{}\t{name}\n", lifecycle::address_of_host(address));
        }
        let file = |path: &str, text: String| ProvidedFile { path: path.into(), text };
        vec![
            file("/etc/hosts", hosts),
            file("/etc/hostname", format!("{HOSTNAME}\n")),
            file("/etc/resolv.conf", lifecycle::resolv_conf(&HostConfig::default())),
        ]
    }

    // --- Mounts

    async fn mount(
        self: &Rc<Self>,
        mount: &RunMount,
        run: &RunAction,
        extras: &mut Extras,
    ) -> Result<(), Failure> {
        let (target, read_only) = (mount.target.clone(), mount.is_read_only);
        match &mount.content {
            Content::Files { source: Source::State(state), path } if read_only => {
                let snapshot = self.state(*state).await?;
                let image = self.image_of(&snapshot).await?;
                let cleaned = clean(&format!("/{path}"));
                let subpath = if cleaned == "/" {
                    None
                } else {
                    let picked = self.files_of(&snapshot).await?.take(&cleaned).await?;
                    let real = picked.path.trim_matches('/');
                    (!real.is_empty()).then(|| real.into())
                };
                extras.mounts.push(Mount::Image { image, target, subpath });
            }
            Content::Files { source, path } => {
                let volume = self.temporary.new_volume()?;
                self.fill(&volume, source, path, None).await?;
                extras.mounts.push(mount_of(volume, &target, read_only));
            }
            Content::Cache { id, sharing, start, owner, mode } => {
                let start = Start { files: start.as_ref(), owner: *owner, mode: *mode };
                let title = format!(
                    "cached mount {target} from exec {} with id {id:?}",
                    run.arguments.join(" ")
                );
                let volume = self.cache_volume(id, *sharing, start, title, extras).await?;
                extras.mounts.push(mount_of(volume, &target, read_only));
            }
            Content::Memory { size } => {
                let size = size.and_then(|size| u64::try_from(size).ok()).filter(|size| *size > 0);
                let (mode, uid, gid) = (None, None, None);
                extras.mounts.push(Mount::Tmpfs { target, read_only, size, mode, uid, gid });
            }
            Content::Secret { id, is_required, variable, owner: (uid, gid), mode } => {
                let Some(secret) = self.order.secrets.get(id) else {
                    return match is_required {
                        true => Err(ApiError::invalid(format!("secret {id}: not found")).into()),
                        false => Ok(()),
                    };
                };
                if let Some(name) = variable {
                    let value = String::from_utf8_lossy(secret);
                    extras.environment.push(format!("{name}={value}"));
                }
                if !target.is_empty() {
                    let entry = Entry { mode: *mode, uid: *uid, gid: *gid, ..Entry::default() };
                    self.mount_file(&target, entry, secret, extras).await?;
                }
            }
            Content::Ssh { id, is_required } => {
                if *is_required {
                    return Err(ApiError::unsupported(format!(
                        "wci cannot pass on SSH keys ({id}) to a build yet"
                    ))
                    .into());
                }
            }
        }
        Ok(())
    }

    /// Mounts a file that only exists for this step.
    async fn mount_file(
        &self,
        target: &str,
        entry: Entry,
        data: &[u8],
        extras: &mut Extras,
    ) -> Result<()> {
        let volume = self.temporary.new_volume()?;
        let entry = Entry { path: TOP.into(), size: data.len() as u64, ..entry };
        let archive =
            [tar::header(&entry), data.to_vec(), tar::fill_up(entry.size), tar::END.to_vec()];
        self.unpack(&volume, stream::iter(archive.map(Ok)).boxed_local()).await?;
        extras.mounts.push(mount_of(volume, target, true));
        Ok(())
    }

    /// The folder of `--mount=type=cache`, which stays for the next build.
    async fn cache_volume(
        self: &Rc<Self>,
        id: &str,
        sharing: Sharing,
        start: Start<'_>,
        title: String,
        extras: &mut Extras,
    ) -> Result<String, Failure> {
        let cache = &self.engine.cache;
        let mut files = String::new();
        if let Some((source, path)) = start.files {
            files = self.files_from(source).await?.take(path).await?.digest().await?;
        }
        let key = digest(&format!("mount {id:?} {:?} {:o} {files}", start.owner, start.mode));
        // Two programs that start at the same time must not both create it.
        let turn = cache.turn(&self.engine.owner(), &key).await;
        while let Some((record, found)) = self.engine.cached(&key, Time::NEVER) {
            let Kept::Volume(volume) = found.content else { break };
            if cache.is_busy(&record) && sharing == Sharing::Private {
                // Each of them gets a folder of its own.
                break;
            }
            if cache.is_busy(&record) && sharing == Sharing::Locked {
                let is_free = cache.changed.until(|| (!cache.is_busy(&record)).then_some(()));
                select(pin!(is_free), pin!(self.stop.wait())).await;
                self.stop.check()?;
                continue;
            }
            cache.hold(&record);
            extras.held.push(record);
            return Ok(volume);
        }

        let volume = self.temporary.new_volume()?;
        let changes = Changes { owner: Some(start.owner), mode: Some(Mode::Number(start.mode)) };
        match start.files {
            Some((source, path)) => self.fill(&volume, source, path, Some(changes)).await?,
            None => {
                let write = async |layer: &mut Layer<H>| {
                    Ok(layer.folders(&format!("/{TOP}"), &changes, None).await?)
                };
                self.write(None, write, async |archive| self.unpack(&volume, archive).await)
                    .await?;
            }
        }
        let content = Kept::Volume(volume.clone());
        let (record, _) = self.engine.remember(vec![key], title, Vec::new(), content)?;
        self.temporary.keep(&Thing::Volume(volume.clone()));
        cache.hold(&record);
        extras.held.push(record);
        drop(turn);
        Ok(volume)
    }

    async fn unpack(&self, volume: &str, archive: Bytes) -> Result<()> {
        let place = Place::Volume(volume.into());
        Ok(self.engine.host.runtime().write_files(&place, "/", archive, false, false).await?)
    }

    /// Copies files to a volume. If it is a folder, `changes` say who gets it. Otherwise it is an
    /// exact copy.
    async fn fill(
        self: &Rc<Self>,
        volume: &str,
        source: &Source,
        path: &str,
        changes: Option<Changes>,
    ) -> Result<(), Failure> {
        let picked = self.files_from(source).await?.take(path).await?;
        let write = async |layer: &mut Layer<H>| {
            if picked.is_folder() {
                let top = changes.unwrap_or_else(|| picked.as_it_is());
                layer.folders(&format!("/{TOP}"), &top, None).await?;
            }
            Ok(layer.copy(&picked, &format!("/{TOP}"), &Changes::default()).await?)
        };
        self.write(None, write, async |archive| self.unpack(volume, archive).await).await
    }

    // --- The changes

    /// The folders and files that only exist because something is mounted there. Like BuildKit, this
    /// leaves them out of the layer.
    async fn stubs(&self, spec: &ContainerSpec) -> Result<BTreeSet<String>> {
        let files = Files::of_step(self.engine.clone(), &spec.id);
        let mounts = spec.mounts.iter().map(Mount::target);
        let mut stubs = BTreeSet::new();
        for target in ALWAYS_MOUNTED.into_iter().chain(mounts) {
            let mut path = files.resolve(target).await?;
            while path != "/" && files.stat(&path).await?.is_none() {
                let above = parent(&path).to_owned();
                stubs.insert(std::mem::replace(&mut path, above));
            }
        }
        Ok(stubs)
    }
}

fn mount_of(volume: String, target: &str, read_only: bool) -> Mount {
    Mount::Volume {
        name: volume,
        target: target.into(),
        read_only,
        subpath: Some(TOP.into()),
        copy: false,
        file: false,
        fake_owner: false,
    }
}

/// Leaves out the places where something was mounted, unless there is more in them now.
fn without_stubs(layer: Bytes, stubs: BTreeSet<String>) -> Bytes {
    if stubs.is_empty() {
        return layer;
    }
    struct Rest {
        reader: Reader,
        stubs: BTreeSet<String>,
        /// Stubs that may still turn out to be real, with the bytes of their headers.
        waiting: Vec<(String, Vec<u8>)>,
        size: Option<u64>,
        is_done: bool,
    }
    let rest =
        Rest { reader: Reader::new(layer), stubs, waiting: Vec::new(), size: None, is_done: false };
    stream::try_unfold(rest, |mut rest| async move {
        if rest.is_done {
            return Ok(None);
        }
        if let Some(size) = rest.size {
            if let Some(piece) = rest.reader.data().await? {
                return Ok(Some((piece, rest)));
            }
            rest.size = None;
            return Ok(Some((tar::fill_up(size), rest)));
        }
        loop {
            let Some(entry) = rest.reader.next().await? else {
                rest.is_done = true;
                return Ok(Some((tar::END.to_vec(), rest)));
            };
            let path = join("/", entry.path.trim_matches('/'));
            let is_empty = entry.kind == Kind::Folder || entry.size == 0;
            if rest.stubs.contains(&path) && is_empty {
                rest.waiting.push((path, tar::header(&entry)));
                continue;
            }
            let mut bytes = Vec::new();
            rest.waiting.retain(|(stub, header)| {
                let is_above =
                    path.strip_prefix(stub.as_str()).is_some_and(|it| it.starts_with('/'));
                if is_above {
                    bytes.extend(header);
                }
                !is_above
            });
            bytes.extend(tar::header(&entry));
            rest.size = Some(entry.size);
            return Ok(Some((bytes, rest)));
        }
    })
    .boxed_local()
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::executor::block_on;

    fn paths(layer: Bytes) -> Vec<String> {
        block_on(async {
            let mut reader = Reader::new(layer);
            let mut paths = Vec::new();
            while let Some(entry) = reader.next().await.unwrap() {
                let data = reader.all(100).await.unwrap();
                paths.push(format!("{}{}", entry.path, String::from_utf8(data).unwrap()));
            }
            paths
        })
    }

    #[test]
    fn leaves_out_where_something_was_mounted() {
        let file = |path: &str, data: &str| {
            let is_folder = path.ends_with('/');
            let kind = if is_folder { Kind::Folder } else { Kind::File };
            let entry =
                Entry { path: path.into(), kind, size: data.len() as u64, ..Entry::default() };
            [tar::header(&entry), data.into(), tar::fill_up(entry.size)].concat()
        };
        let layer = [
            file("cache/", ""),
            file("cache/deep/", ""),
            file("etc/", ""),
            file("etc/hosts", ""),
            file("etc/real", "=1"),
            file("other/", ""),
            file("secret", ""),
            file("secrets", "=2"),
            tar::END.to_vec(),
        ];
        let stubs = ["/cache", "/cache/deep", "/etc", "/etc/hosts", "/secret"];
        let layer = stream::iter(layer.map(Ok)).boxed_local();
        let layer = without_stubs(layer, stubs.iter().map(|path| path.to_string()).collect());
        assert_eq!(paths(layer), ["etc/", "etc/real=1", "other/", "secrets=2"]);
    }
}
