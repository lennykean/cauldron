//! Makes environments, one step after the other, and goes on with those that are not complete.

use crate::asking::Asking;
use crate::cache;
use crate::change::remove_containers;
use crate::commands;
use crate::features::{self, Features};
use crate::first;
use crate::git::{self, Address};
use crate::helper::{self, Helper, WAIT};
use crate::left;
use crate::list::{self, folder_for, folder_of, of_container, path_of, repository};
use crate::needs::{self, App, Base, Choice, Dev, Needs, Service};
use crate::programs::Line;
use crate::rows::{Rows, off};
use crate::services::{Outcome, Services, size_of};
use crate::steps::{Stage, image, is_there, newest};
use crate::work::Work;
use crate::{owner, states, templates, words};
use futures::future::join3;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use wci_api::build::{Build, NO_ROOM};
use wci_api::containers::ContainerState;
use wci_api::environments::{
    CONFIGURATION, Container, Environment, FOLDER, HOME_SELECTION, Home, IfMissing, ImageProblem,
    LABEL, LeftOut, Login, METADATA, NeedState, Problem, Reason, SOURCE, Source, Starts, State,
    StepKind,
};
use wci_api::files::FileType;
use wci_api::logins::{GIVEN_FILES, GivenFile};
use wci_api::projects::{Kind, Log, Stream, What};
use wci_api::volumes::split_path;
use wci_api::{Labels, OWN_LABELS};
use wci_compose::api::Place;
use wci_compose::docker::{Result, cause, failure, is_missing};
use wci_compose::project::ServiceVolume;
use wci_compose::run::build;
use wci_compose::run::create::Alone;
use wci_compose::run::images::{Need, pull};
use wci_compose::run::labels::{PROJECT, Row, SERVICE, VERSION};
use wci_compose::run::report::{Context, INTERRUPTED};

const SOCKET: &str = "/var/run/docker.sock";
/// `git`, `docker` and others, for images that do not have them. See cli/tools.
const TOOLS_IMAGE: &str = "cauldron/tools";
/// The folder, in that image and in the container.
const TOOLS: &str = "opt/cauldron";

/// If an image has none, its programs still find each other.
const USUAL_PATH: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/// Where an environment is, as far as somebody knows.
#[derive(Clone, Debug)]
pub struct Site {
    pub source: Source,
    pub home: Option<Home>,
    /// Not known yet if the image decides it.
    pub folder: Option<String>,
    /// Not there yet if there are no files.
    pub volume: Option<String>,
    /// Where the folder is in the volume.
    pub volume_path: String,
    pub container: Option<String>,
    pub state: ContainerState,
    /// When the container was started or stopped last.
    pub used: Option<u64>,
}

impl Site {
    pub fn of(environment: &Environment) -> Site {
        Site {
            source: environment.source.clone().unwrap_or_default(),
            home: environment.home.clone(),
            folder: Some(environment.folder.clone()),
            volume: environment.volume.clone(),
            volume_path: environment.volume_path.clone(),
            container: environment.container.clone(),
            state: environment.state.unwrap_or_default(),
            used: environment.used,
        }
    }

    pub fn labels(&self, name: &str, folder: &str) -> Labels {
        let source = serde_json::to_string(&self.source).expect("this is always valid JSON");
        let mut labels = BTreeMap::from([
            (LABEL.into(), name.into()),
            (FOLDER.into(), folder.into()),
            (SOURCE.into(), source),
        ]);
        if let Some(home) = &self.home {
            labels.insert(HOME_SELECTION.into(), json!(home).to_string());
        }
        labels
    }

    /// What somebody has chosen for a project without files.
    fn choice(&self) -> Result<Choice> {
        Ok(match (&self.source.image, &self.source.template) {
            (Some(image), _) => Choice::Image(image.clone()),
            (None, Some(id)) => {
                let languages = templates::languages(id);
                Choice::Languages(languages.ok_or_else(|| failure(words::no_template(id)))?)
            }
            (None, None) => Choice::Nothing,
        })
    }
}

/// The repository with the files of a new environment.
pub struct Clone {
    pub address: Address,
    pub login: Option<Login>,
}

impl Clone {
    /// Nothing if the source is no repository. The address can bring a login along.
    pub fn of(source: &Source, login: Option<Login>) -> std::result::Result<Option<Clone>, String> {
        let Some(git) = &source.git else { return Ok(None) };
        let mut address = Address::read(git)?;
        if let Some(branch) = source.branch.as_ref().filter(|branch| !branch.is_empty()) {
            if branch.starts_with('-') {
                return Err(format!("{branch} is not a possible name of a branch"));
            }
            address.branch = Some(branch.clone());
        }
        if let Some(path) = &source.path {
            address.folder = git::folder_in(path);
        }
        let login = login.or(address.login.take());
        Ok(Some(Clone { address, login }))
    }
}

/// What to do with the containers that are there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum How {
    /// They stay, and those that are missing come to them.
    Open,
    /// The one to work in is replaced, and the others if something about them has changed.
    Rebuild,
    /// The same with the newest images, and without what earlier builds and tools have kept.
    Anew,
}

/// Makes a new environment. If its files cannot be had, nothing stays but the reason. If something
/// fails after that, the files stay, and `open` goes on.
pub async fn create(
    work: &Work,
    source: Source,
    home: Option<Home>,
    clone: Option<Clone>,
    files_only: bool,
    if_missing: IfMissing,
) -> Result<i64> {
    let docker = &work.context.docker;
    let mut site = Site {
        folder: source.image.is_none().then(|| folder_of(&work.name, &source)),
        volume: source.volume.clone(),
        volume_path: path_of(Some(&source)),
        container: None,
        state: ContainerState::default(),
        used: None,
        home,
        source,
    };
    if let Some(clone) = &clone {
        let repository = get_repository(work, &site, clone);
        let cloned = work.context.unless_interrupted(repository).await;
        // What has begun ends first, or it would leave something behind.
        docker.settled().await;
        helper::remove(docker, &work.name).await?;
        match cloned {
            Some(Ok(source)) => {
                site.folder = Some(folder_of(&work.name, &source));
                site.volume_path = path_of(Some(&source));
                site.source = source;
                site.volume = Some(work.name.clone());
            }
            failed => {
                work.owners.remove_files(&work.name).await?;
                return failed.map_or(Ok(INTERRUPTED), |result| result.map(|_| 0));
            }
        }
    }
    if site.source.folder.is_some() {
        // Only the page can read it. It puts the files there, and then `open` goes on.
        site.volume =
            Some(new_volume(work, &site.labels(&work.name, &folder_for(&work.name))).await?);
        work.known.records.change(&work.name, |record| record.draft = None);
        work.known.operations.note_change();
        return Ok(0);
    }
    if site.source.template.is_some() {
        // Its window opens as soon as there is a place for files, and shows how the rest gets on.
        let folder = folder_for(&work.name);
        site.volume = Some(new_volume(work, &site.labels(&work.name, &folder)).await?);
        work.known.records.change(&work.name, |record| record.draft = None);
        work.known.operations.note_change();
    }
    Box::pin(set_up(work, site, How::Open, files_only, if_missing, None)).await
}

/// Returns its name.
async fn new_volume(work: &Work, labels: &Labels) -> Result<String> {
    let settings = json!({ "Name": work.name, "Labels": labels });
    Ok(work.context.docker.create_volume(&settings).await?.name)
}

/// Returns the source, now that it is known what is a branch and what a folder.
async fn get_repository(work: &Work, site: &Site, clone: &Clone) -> Result<Source> {
    let Clone { address, login } = clone;
    let (context, name) = (&work.context, &work.name);
    let docker = &context.docker;
    let stage = Stage::begin(context, StepKind::Files, words::cloning(address));
    let clone = async {
        if !is_there(context, git::IMAGE).await? {
            pull(context, &Need::named(git::IMAGE), false).await?;
        }
        let show = |helper: &Helper, line: Line| {
            if let Some(percent) = git::progress(line.text) {
                stage.progress(percent, Some(100));
            }
            let text = line.text.trim_end();
            if !line.is_temporary && !text.is_empty() {
                context.tell(What::Log(Log {
                    container: helper.id().into(),
                    name: "git".into(),
                    service: String::new(),
                    stream: Stream::Stderr,
                    text: text.into(),
                    timestamp: None,
                }));
            }
        };
        let mut first = None;
        for address in address.choices() {
            let (branch, path) = (address.branch.clone(), address.folder.clone());
            let source = Source { branch, path, ..site.source.clone() };
            let folder = folder_of(name, &source);
            let root = folder.strip_suffix(&path_of(Some(&source))).unwrap_or(&folder);
            let site = Site { source: source.clone(), ..site.clone() };
            let labels = site.labels(name, &folder);
            let helper = Helper::new(docker, name, git::IMAGE, root, &labels, &address.url).await?;
            let show = |line: Line| show(&helper, line);
            match git::clone(&helper, &address, login.as_ref(), show).await? {
                git::Cloned::Failed(trouble) => {
                    let has_no_branch = trouble.reason == Some(Reason::Branch);
                    // The first one is what somebody has asked for, or the only one that it can be.
                    first.get_or_insert((address, trouble));
                    if !has_no_branch {
                        break;
                    }
                    helper::remove(docker, name).await?;
                    work.owners.remove_files(name).await?;
                }
                cloned => return Ok((cloned, source)),
            }
        }
        let (address, trouble) = first.expect("there is always one choice");
        let text = words::not_cloned(&address, login.as_ref(), &trouble);
        Ok((git::Cloned::Failed(git::Trouble { text, ..trouble }), Source::default()))
    };
    match clone.await {
        Ok((git::Cloned::Without(missing), source)) => {
            let found = repository(docker, &("volume", name.clone()), "").await;
            let branch = found.and_then(|found| found.branch);
            stage.done(&words::cloned(address, branch.as_deref()));
            for (folder, trouble) in &missing {
                context.warn(words::without_submodule(folder, trouble));
            }
            Ok(source)
        }
        Ok((git::Cloned::Failed(trouble), _)) => Err(stage.failed(trouble.reason, trouble.text)),
        Err(error) => stage.run("", async { Err(error) }).await,
    }
}

/// Takes the files of the person out of the container to work in, such as `~/.aws:/root/.aws`. It
/// runs already before somebody has allowed them, so it gets them then, and not with its mounts.
fn files_of_person(dev: &mut Dev) -> Vec<GivenFile> {
    let Some(service) = dev.project.services.get_mut(&dev.service) else { return Vec::new() };
    let is_theirs =
        |mount: &mut ServiceVolume| mount.kind == "bind" && mount.source.starts_with("~/");
    let theirs = service.container.volumes.extract_if(.., is_theirs);
    let given = theirs.map(|mount| GivenFile {
        name: mount.source,
        to: Some(mount.target),
        write: !mount.read_only,
    });
    given.collect()
}

/// Somebody has written that service for their PC. What it has from there is no reason to have no
/// container at all.
fn leave_mounts_out(dev: &mut Dev, file: Option<&str>) -> Option<LeftOut> {
    dev.instead_of.as_ref()?;
    let service = dev.project.services.get_mut(&dev.service)?;
    let is_elsewhere =
        |mount: &mut ServiceVolume| mount.kind == "bind" && !is_of_project(&mount.source);
    let left = service.container.volumes.extract_if(.., is_elsewhere);
    let parts: Vec<_> = left.map(|mount| format!("the mount of {}", mount.source)).collect();
    let from = file.unwrap_or_default().into();
    (!parts.is_empty()).then_some(LeftOut { from, parts })
}

/// What the files of a project say, and those files.
pub async fn read(work: &Work, site: &Site) -> Result<(Needs, Option<Rc<dyn Place>>)> {
    let mut place = match &site.volume {
        Some(volume) => Some(work.files(volume).await?),
        None => None,
    };
    let choice = site.choice()?;
    let mut needs = match &mut place {
        Some(place) => {
            let usual = folder_of(&work.name, &site.source);
            let runs_only = work.known.records.get(&work.name).runs_only;
            let folder = &site.volume_path;
            let find = async |place: &Rc<dyn Place>| {
                Box::pin(needs::find(&**place, folder, &usual, &choice, runs_only)).await
            };
            let mut needs = find(place).await;
            // Each time, one variable less is unset.
            while let Some(volume) = &site.volume
                && left::give_passwords(work, volume, folder, &needs.unset()).await?
            {
                // The old one goes on with the files that it knows.
                *place = work.files(volume).await?;
                needs = find(place).await;
            }
            needs
        }
        None => Needs::of_choice(&choice).ok_or_else(|| failure(words::no_files(&work.name)))?,
    };
    if let (Some(dev), Some(place)) = (&mut needs.dev, &place) {
        needs.files.extend(files_of_person(dev));
        for problem in place.settle(&mut dev.project).await {
            work.context.warn(problem.text());
        }
        needs.left_out.extend(leave_mounts_out(dev, needs.file.as_deref()));
    }
    if work.known.records.get(&work.name).runs_only {
        let Some(app) = &needs.app else {
            let text = needs.mistake.map(|mistake| mistake.text);
            return Err(failure(text.unwrap_or_else(|| words::no_compose_file(&work.name))));
        };
        needs::keep_used(&mut needs.asks, app);
        needs.text = words::only_runs(&app.file, &app.names());
    }
    work.look_for(&mut needs.asks).await;
    if let Some(app) = &mut needs.app {
        app.compare(&needs.asks);
    }
    Ok((needs, place))
}

/// The same, for a container that is made of it now, if there `is_new` one.
async fn look(
    work: &Work,
    site: &mut Site,
    is_new: bool,
) -> Result<(Needs, Option<Rc<dyn Place>>)> {
    let (mut needs, place) = Box::pin(read(work, site)).await?;
    if is_new {
        let left_out = settle_folder(work, site, &needs);
        needs.left_out.extend(left_out);
    }
    Ok((needs, place))
}

/// The project is where its files say. Returns what cannot be done of that.
fn settle_folder(work: &Work, site: &mut Site, needs: &Needs) -> Option<LeftOut> {
    if site.source.image.is_some() {
        return None;
    }
    let usual = folder_of(&work.name, &site.source);
    let wanted = needs.dev.as_ref().and_then(|dev| dev.folder.clone());
    let wanted = wanted.filter(|folder| *folder != usual);
    // The rest of the repository is around it.
    let (folder, left_out) = match wanted {
        Some(folder) if site.volume_path != "/" => (None, Some(words::part_elsewhere(&folder))),
        folder => (folder, None),
    };
    work.known.records.change(&work.name, |record| {
        if folder.is_some() || record.folder.is_some() {
            site.folder = Some(folder.clone().unwrap_or(usual));
        }
        if let Some(draft) = &mut record.draft {
            draft.folder = site.folder.clone().unwrap_or_default();
        }
        record.folder = folder;
    });
    let from = needs.file.clone().unwrap_or_default();
    left_out.map(|part| LeftOut { from, parts: vec![part] })
}

/// Everything after the files: the container to work in, the others next to it, and the packages. If
/// somebody only wants to run it, it is just the others.
/// With `again`, only these services start, because the others did not run before.
/// It is large, so whoever calls it puts it into a box. Otherwise, everything that is around it has the
/// same size on the stack once more.
pub async fn set_up(
    work: &Work,
    site: Site,
    how: How,
    files_only: bool,
    if_missing: IfMissing,
    again: Option<&BTreeSet<String>>,
) -> Result<i64> {
    let context = &work.context;
    let before = work.known.records.get(&work.name);
    let runs_only = before.runs_only;
    let is_made = if runs_only { before.took.is_some() } else { site.container.is_some() };
    let is_new = !is_made || how != How::Open;
    let begun = context.docker.now().milliseconds();
    let mut site = site;
    let has_new = is_new && !runs_only;
    let mut found = look(work, &mut site, has_new).await;
    let mut failed = Vec::new();
    if site.source.git.is_some() && before.draft.is_some() {
        // Windows open now, and need to know the folder.
        work.known.records.change(&work.name, |record| record.draft = None);
        work.known.operations.note_change();
    }
    if has_new
        && !files_only
        && let Ok((needs, _)) = &found
        && !needs.first.is_empty()
    {
        failed = first::run(work, &site, &needs.first).await;
        if work.is_interrupted() {
            context.docker.settled().await;
            return Ok(INTERRUPTED);
        }
        // Mostly, it has written files that the others need.
        found = look(work, &mut site, has_new).await;
    }
    let (mut needs, place) = found?;
    let has_begun_empty = site.source.image.is_some() || site.source.template.is_some();
    if has_begun_empty && !is_new {
        // Whoever has added a package has installed it, too. A new container does not have it.
        needs.setup.retain(|setup| setup.program.is_none());
    }
    let asking = &Asking::new(work, site.volume.as_deref(), &site.volume_path);
    // For an empty project, everybody knows what they have chosen.
    if is_new && !(has_begun_empty && needs.file.is_none()) {
        let stage = Stage::begin(context, StepKind::Configuration, needs.text.clone());
        stage.done(&needs.text);
        for left_out in &needs.left_out {
            context.warn(words::leaves_out(left_out));
        }
    }
    // The log has said it already, and why. This is for the page of the project.
    if !failed.is_empty() {
        let from = needs.file.clone().unwrap_or_default();
        let parts = failed.iter().map(|command| words::part_failed(command)).collect();
        needs.left_out.push(LeftOut { from, parts });
    }
    let missing: Vec<_> = needs.asks.iter().filter(|need| need.is_lacking()).collect();
    if !missing.is_empty() && !files_only {
        let text = words::lacks(&work.name, &missing);
        match if_missing {
            IfMissing::Refuse => return Err(failure(text)),
            IfMissing::Ask if work.is_patient || asking.is_somebody_there().await => {}
            IfMissing::Ask => return Err(failure(text)),
            IfMissing::Warn => {
                context.warn(text);
                for need in needs.asks.iter_mut().filter(|need| need.is_lacking()) {
                    need.state = NeedState::Skipped;
                }
                if let Some(app) = &mut needs.app {
                    app.compare(&needs.asks);
                }
            }
        }
    }
    let rows = rows(work, &site, &needs, files_only).await?;
    let starts = is_new || site.state != ContainerState::Running;
    work.owners.keep_needs(&work.name, &needs.asks);
    work.known.records.change(&work.name, |record| {
        record.ports = needs.all_ports();
        record.other_ports_attributes = needs.other_ports_attributes.clone();
        record.needs = needs.asks.clone();
        record.configuration = needs.file.clone().filter(|_| runs_only);
        record.applied = if is_new { Some(begun) } else { record.applied }.filter(|_| runs_only);
        if starts {
            // They come when everything is there that they need.
            record.start.clear();
        }
    });
    work.known.records.write(&*work.keep).await;
    if files_only {
        return Ok(0);
    }
    let work = &work.with_files(place);
    let ran = |row: &Container| {
        matches!(row.state, State::Running | State::Done) || row.starts != Starts::Always
    };
    let is_change = is_new || !rows.list().iter().all(ran);

    let own = match runs_only {
        true => None,
        false => {
            let own = own_container(work, &site, &mut needs, &rows, how);
            let Some(own) = context.unless_interrupted(own).await else {
                context.docker.settled().await;
                return Ok(INTERRUPTED);
            };
            Some(own?)
        }
    };
    // There is a container now. What comes next can take long, and people can load the page again.
    work.known.records.write(&*work.keep).await;
    let id = own.as_ref().and_then(|own| own.container.clone());
    // Those that are off start now, so the setup can wait for them.
    for service in needs.app.iter_mut().flat_map(|app| &mut app.services) {
        if let Some(again) = again {
            // What starts on demand comes back as well if it ran.
            let runs = again.contains(&service.name);
            service.starts = if runs { Starts::Always } else { Starts::ByHand };
            if !runs {
                rows.stay_off(&service.name);
                continue;
            }
        }
        if matches!(rows.state(&service.name), Some(State::Stopped | State::Failed)) {
            rows.rest(&service.name);
        }
    }
    let commands = async {
        let (Some(own), Some(id)) = (&own, &id) else { return true };
        let have_worked = Box::pin(commands::run(work, &rows, id, &own.folder, &needs)).await;
        if have_worked && asking.complete().await {
            start_programs(work, &needs);
        }
        have_worked
    };
    let commands = context.unless_interrupted(commands);
    let start = own.as_ref().and_then(|own| own.used);
    let services = services(work, &site, &rows, id.as_deref(), start, asking, &needs);
    let runs = async {
        let outcome = match needs.app.clone() {
            Some(app) => services.run(app, how == How::Open).await,
            None => Ok(Outcome::Runs),
        };
        if !asking.lacking().is_empty() && asking.refused().is_none() {
            // Only the programs still wait for somebody.
            work.give_turn();
            let _pause = work.pause();
            context.unless_interrupted(asking.complete()).await;
        }
        outcome
    };
    let asks = context.unless_interrupted(asking.run());
    // Their boxes keep them off the stack.
    let all = join3(Box::pin(commands), Box::pin(runs), Box::pin(asks));
    let (commands, outcome, asked) = all.await;
    let outcome = outcome?;
    asked.transpose()?;
    let (Some(have_worked), false) = (commands, outcome == Outcome::Interrupted) else {
        return Ok(INTERRUPTED);
    };
    if let Some(mistake) = &needs.mistake {
        let file = mistake.range.as_ref().map(|range| &*range.file);
        let stage = Stage::begin(context, StepKind::Services, words::reads(file));
        return Err(stage.failed(None, mistake.text.clone()));
    }
    rows.finish();
    if outcome == Outcome::Runs && have_worked && is_change {
        work.known.records.change(&work.name, |record| record.took = Some(work.took()));
        work.known.operations.note_change();
    }
    if let Some(app) = needs.app.as_ref().filter(|_| again.is_none())
        && context.unless_interrupted(services.create(app)).await.is_none()
    {
        return Ok(INTERRUPTED);
    }
    if how != How::Open && rows.list().iter().any(|row| row.kept.is_some()) {
        // What somebody has written still waits.
        work.known.records.change(&work.name, |record| record.applied = before.applied);
    }
    first_problem(&rows.list()).map_or(Ok(0), |text| Err(failure(text)))
}

/// The containers next to `own`, which has begun at `start`.
fn services<'a>(
    work: &'a Work,
    site: &'a Site,
    rows: &'a Rc<Rows>,
    own: Option<&'a str>,
    start: Option<u64>,
    asking: &'a Asking<'a>,
    needs: &Needs,
) -> Services<'a> {
    let aliases = needs.dev.as_ref().map(|dev| dev.aliases.clone()).unwrap_or_default();
    let text = needs.app.as_ref().and_then(|app| app.text.clone());
    Services { work, site, rows, own, aliases, start, text, asking }
}

/// The rows say what is wrong.
fn first_problem(rows: &[Container]) -> Option<String> {
    rows.iter().find_map(|row| {
        let text = row.kept.as_ref().or(row.problem.as_ref().map(|problem| &problem.text))?;
        Some(format!("{}: {text}", row.name))
    })
}

/// One row for each container, as it is now.
async fn rows(work: &Work, site: &Site, needs: &Needs, files_only: bool) -> Result<Rc<Rows>> {
    let docker = &work.context.docker;
    let (state, text) = match files_only {
        true => (State::Stopped, words::NOT_STARTED),
        false => (State::Waiting, words::WAITS),
    };
    let own = Container {
        name: words::container(&work.name),
        is_environment: true,
        image: match &needs.base {
            Base::Image(image) => Some(image.clone()),
            Base::Build(_) | Base::Dev(_) => None,
        },
        dockerfile: match &needs.base {
            Base::Dev(file) => Some(file.clone()),
            Base::Image(_) | Base::Build(_) => None,
        },
        languages: needs.languages.iter().map(ToString::to_string).collect(),
        container: site.container.clone(),
        state,
        text: text.into(),
        ..Container::default()
    };
    let runs_only = work.known.records.get(&work.name).runs_only;
    let mut all = if runs_only { Vec::new() } else { vec![own] };
    if let Some(App { file, services, .. }) = &needs.app {
        all.extend(services.iter().map(|service| row(file, service, state, text)));
    }
    let there = states::of_projects(docker).await?.remove(&work.name).unwrap_or_default();
    let start = match site.state {
        ContainerState::Running => site.used,
        _ => None,
    };
    let all = states::rows(docker, &work.known, all, &there, start).await;
    Ok(work.rows(Some(all)))
}

/// `file` is the Compose file. `state` and `text` are for services that can start.
fn row(file: &str, service: &Service, state: State, text: &str) -> Container {
    let own = Container {
        name: service.name.clone(),
        service: Some(service.name.clone()),
        image: service.image.clone(),
        dockerfile: service.build.as_ref().and_then(|build| build.dockerfile.clone()),
        unused_dockerfile: service.unused_dockerfile.clone(),
        waits_for: service.waits_for.clone(),
        lacks: service.lacks.clone(),
        is_task: service.is_task,
        starts: service.starts,
        ..Container::default()
    };
    if service.starts != Starts::Always {
        return Container { state: State::Stopped, text: off(service.starts, false).into(), ..own };
    }
    let problem = service.missing.as_ref().map(|missing| Problem {
        text: words::missing(file, missing),
        missing: Some(missing.clone()),
        ..Problem::default()
    });
    let text = match &service.missing {
        Some(missing) => words::needs_file(&missing.file),
        None if !service.lacks.is_empty() && state == State::Stopped => {
            words::needs(&service.lacks)
        }
        None if !service.lacks.is_empty() => words::waits_for(&service.lacks),
        None if service.waits_for.is_empty() || state == State::Stopped => text.into(),
        None => words::waits_for(&service.waits_for),
    };
    Container { state, text, problem, ..own }
}

/// Everything is there for what people want to have running.
fn start_programs(work: &Work, needs: &Needs) {
    work.known.records.change(&work.name, |record| record.start = needs.run.clone());
    work.known.operations.note_change();
}

/// Starts some of the containers again, or for the first time.
pub async fn start_some(work: &Work, environment: Environment, names: Vec<String>) -> Result<i64> {
    let site = Site::of(&environment);
    let own_name = words::container(&work.name);
    let (mut needs, place) = read(work, &site).await?;
    // One that has never run is only in the files.
    let known = |name: &str| {
        environment.containers.iter().any(|row| row.name == name)
            || needs.app.iter().any(|app| app.services.iter().any(|service| service.name == name))
    };
    if let Some(name) = names.iter().find(|name| !known(name)) {
        return Err(failure(words::no_container(&work.name, name)));
    }
    let work = &work.with_files(place);
    let asking = &Asking::new(work, site.volume.as_deref(), &site.volume_path);
    work.owners.keep_needs(&work.name, &needs.asks);
    let begun = work.context.docker.now().milliseconds();
    work.known.records.change(&work.name, |record| {
        record.needs = needs.asks.clone();
        // The first start of a project that only runs can be one of some containers.
        if record.runs_only && record.applied.is_none() {
            (record.configuration, record.applied) = (needs.file.clone(), Some(begun));
        }
    });
    // If something else goes on, it has the same list.
    let is_alone = !work.known.has_rows(&work.name);
    let rows = match environment.containers.is_empty() {
        // It has never run. Those that do not start now have a row as well.
        true if is_alone => rows(work, &site, &needs, true).await?,
        _ => work.rows(is_alone.then(|| environment.containers.clone())),
    };
    let mut names = names;
    let (mut own, mut has_worked) = (environment.clone(), true);
    if names.contains(&own_name) {
        names.retain(|name| *name != own_name);
        own = Box::pin(own_container(work, &site, &mut needs, &rows, How::Open)).await?;
        let id = own.container.clone().unwrap_or_default();
        let commands = Box::pin(commands::run(work, &rows, &id, &own.folder, &needs));
        match work.context.unless_interrupted(commands).await {
            Some(result) => has_worked = result,
            None => return Ok(INTERRUPTED),
        }
        if has_worked && asking.lacking().is_empty() {
            start_programs(work, &needs);
        }
    }
    if !names.is_empty() {
        let runs = own.state == Some(ContainerState::Running);
        let id = own.container.as_deref().filter(|_| runs);
        let start = own.used.filter(|_| runs);
        let services = services(work, &site, &rows, id, start, asking, &needs);
        let app = needs.app.as_mut().ok_or_else(|| {
            let text = needs.mistake.map(|mistake| mistake.text);
            failure(text.unwrap_or_else(|| words::no_container(&work.name, &names[0])))
        })?;
        let wanted = app.services.iter().filter(|service| names.contains(&service.name));
        if wanted.flat_map(|service| &service.lacks).next().is_some() {
            if !asking.is_somebody_there().await {
                let missing: Vec<_> = needs.asks.iter().filter(|need| need.is_lacking()).collect();
                return Err(failure(words::lacks(&work.name, &missing)));
            }
            match work.context.unless_interrupted(Box::pin(asking.run())).await {
                Some(result) => result?,
                None => return Ok(INTERRUPTED),
            }
            app.compare(&asking.needs());
            for service in &app.services {
                rows.change(&service.name, |row| row.lacks = service.lacks.clone());
            }
        }
        if Box::pin(services.start(app, &names)).await? == Outcome::Interrupted {
            return Ok(INTERRUPTED);
        }
    }
    let mut list = rows.list();
    list.retain(|row| names.contains(&row.name) || row.is_environment && !has_worked);
    first_problem(&list).map_or(Ok(0), |text| Err(failure(text)))
}

/// Starts the container to work in. If there is none, or if it has to be replaced, this makes a new
/// one.
async fn own_container(
    work: &Work,
    site: &Site,
    needs: &mut Needs,
    rows: &Rc<Rows>,
    how: How,
) -> Result<Environment> {
    let context = &work.context;
    let docker = &context.docker;
    let row = words::container(&work.name);
    let result = async {
        let old = site.container.as_ref().filter(|_| how == How::Open);
        let is_new = old.is_none();
        // Only this is known about the image of a new one: why it could not be made, and what it lacks.
        let mut about_image = Vec::new();
        let (id, problem) = match old {
            Some(id) => {
                match site.state {
                    ContainerState::Running | ContainerState::Restarting => {}
                    ContainerState::Paused => docker.unpause(id).await?,
                    _ => {
                        rows.show(&row, State::Working, words::STARTS);
                        let text = words::starting(&row);
                        let stage = Stage::begin(context, StepKind::Containers, text);
                        stage.run(&words::runs(&row), docker.start(id)).await?;
                    }
                }
                // Containers have the labels of their image, too.
                let config = docker.container(id).await?.config;
                if let Some(label) = config.labels.get(METADATA) {
                    let folder = config.labels.get(FOLDER).unwrap_or(&config.working_dir);
                    needs.add_label(&work.name, &config.image, folder, label).await;
                }
                (id.clone(), None)
            }
            None => {
                let Tools { image, problem, folders } = tools(work, site, needs, rows, how).await?;
                let config = docker.image(&image).await?.details.config;
                if let Some(label) =
                    config.get("Labels").and_then(|labels| labels[METADATA].as_str())
                {
                    let known = needs.left_out.len();
                    let folder = site.folder.clone().unwrap_or_else(|| folder_for(&work.name));
                    needs.add_label(&work.name, &image, &folder, label).await;
                    for left_out in &needs.left_out[known..] {
                        context.warn(words::leaves_out(left_out));
                    }
                }
                rows.show(&row, State::Working, words::STARTS);
                let stage = Stage::begin(context, StepKind::Containers, words::starting(&row));
                let new = async {
                    // Only now, so that an old one stays if there is no image for a new one.
                    work.known.records.change(&work.name, |record| record.has_container = false);
                    stay_known(work, site).await?;
                    remove_containers(context, &work.name).await?;
                    if how == How::Anew {
                        cache::remove(docker, &work.name).await?;
                    }
                    start_new(work, site, needs, &image).await
                };
                let id = stage.run(&words::runs(&row), new).await?;
                let text = problem.as_ref().map(|problem| problem.text.clone());
                about_image.extend(text.map(|text| ImageProblem { text, detail: None }));
                about_image.extend(without_folders(context, &id, &folders).await);
                (id, problem)
            }
        };
        let environment = of_container(docker, &id).await?;
        let environment = environment.ok_or_else(|| failure(words::unknown(&work.name)))?;
        let left_out = needs::by_file(&needs.left_out);
        let extensions = needs::offered(&needs.extensions);
        work.known.records.change(&work.name, |record| {
            // The old one does not have it either, whatever the files say by now. And only the start of
            // a new one knows everything, such as a command that did not work.
            if is_new {
                record.left_out = left_out;
                record.image_problem = in_one(about_image);
            }
            record.extensions = extensions;
            record.ports = needs.all_ports();
            record.other_ports_attributes = needs.other_ports_attributes.clone();
            record.user_env_probe = needs.user_env_probe.clone();
        });
        rows.change(&row, |row| {
            row.container = Some(id);
            row.image = environment.image.clone().filter(|_| row.image.is_some());
            row.problem = problem;
            (row.state, row.text) = (State::Running, words::RUNS.into());
        });
        Ok(environment)
    };
    match result.await {
        Ok(environment) => {
            let environment = Environment { containers: rows.list(), ..environment };
            context.tell(What::Environment { environment: Box::new(environment.clone()) });
            Ok(environment)
        }
        Err(error) => {
            let text = cause(&error).to_string();
            rows.fail(&row, Problem { text, ..Problem::default() });
            Err(error)
        }
    }
}

/// If somebody else has made the volume with the files, only the container says that there is such an
/// environment. While there is none, and also if there cannot be another one, this does.
async fn stay_known(work: &Work, site: &Site) -> Result<()> {
    let docker = &work.context.docker;
    let (Some(_), Some(volume)) = (&site.container, &site.volume) else { return Ok(()) };
    let labels = docker.volume(volume).await?.labels.unwrap_or_default();
    if labels.get(LABEL) == Some(&work.name) {
        return Ok(());
    }
    let old = list::find(docker, &work.known, &work.name).await?;
    let draft = Environment {
        container: None,
        state: None,
        used: None,
        off: None,
        containers: Vec::new(),
        ..old
    };
    work.known.records.change(&work.name, |record| record.draft = Some(draft));
    Ok(())
}

/// Some scripts lose their download and still say that all is well, so no build has failed. But each feature
/// says where its programs are. Some name folders for programs that nobody has asked for, too, so this is
/// only about those of which no folder is there. People can work without them, so it is a warning.
async fn without_folders(
    context: &Context,
    id: &str,
    features: &[(String, Vec<String>)],
) -> Vec<ImageProblem> {
    let mut all = Vec::new();
    for (feature, folders) in features.iter().filter(|(_, folders)| !folders.is_empty()) {
        let found = folders.iter().map(|folder| context.docker.stat(id, folder));
        let found = futures::future::join_all(found).await;
        if found.iter().all(|it| it.as_ref().is_err_and(is_missing)) {
            let (text, detail) = (words::not_installed(feature), words::missing_folders(folders));
            context.warn(format!("{text}: {detail}."));
            all.push(ImageProblem { text: format!("{text}."), detail: Some(detail) });
        }
    }
    all
}

/// The page has one line for the image.
fn in_one(all: Vec<ImageProblem>) -> Option<ImageProblem> {
    all.into_iter().reduce(|one, other| {
        let details: Vec<String> = one.detail.into_iter().chain(other.detail).collect();
        let detail = Some(details.join(", ")).filter(|it| !it.is_empty());
        ImageProblem { text: format!("{} {}", one.text, other.text), detail }
    })
}

struct Tools {
    image: String,
    /// Why it is not the right one.
    problem: Option<Problem>,
    /// Those that the features add to `PATH`, by their names.
    folders: Vec<(String, Vec<String>)>,
}

/// The image for the container to work in. If nobody can make the right one, there is a simpler one,
/// and the reason.
async fn tools(
    work: &Work,
    site: &Site,
    needs: &Needs,
    rows: &Rc<Rows>,
    how: How,
) -> Result<Tools> {
    let (image, problem) = base(work, site, needs, rows, how).await?;
    // Without the right base, they do not make much sense either.
    let wanted = needs.dev.as_ref().map(|dev| (&dev.features, &dev.feature_order, dev));
    let Some((features, first, dev)) = wanted.filter(|it| !it.0.is_empty() && problem.is_none())
    else {
        work.known.records.change(&work.name, |record| record.features.clear());
        return Ok(Tools { image, problem, folders: Vec::new() });
    };
    let row = words::container(&work.name);
    let context = {
        let (rows, row) = (rows.clone(), row.clone());
        for_files(&work.heard_by(move |event| rows.notice(&event.what, Some(&row))), site)
    };
    let names = features.iter().map(|feature| &feature.name);
    let names = names.map(|name| features::full_name(name).unwrap_or(name.clone()));
    let names: Vec<String> = names.collect();
    let mut output = Vec::new();
    // Whoever opens a project of a stranger can read it before the first script runs.
    let tell = |names: &[String]| {
        work.known.records.change(&work.name, |record| record.features = names.to_vec());
        work.known.operations.note_change();
    };
    tell(&names);
    // What the project builds itself loses its name to the image with the features.
    let built = match image == row {
        true => Some(context.docker.image(&image).await?.details.id),
        false => None,
    };
    let stage = Stage::begin(&context, StepKind::Image, words::adding(&names));
    let made = async {
        let user = &dev.project.services[&dev.service].container.user;
        let project = match &site.volume {
            Some(volume) => Some((work.files(volume).await?, volume)),
            None => None,
        };
        let project =
            project.as_ref().map(|(place, volume)| (&**place as _, &***volume, &*site.volume_path));
        let mut features = Features::find(&context.docker, project, features, first).await?;
        loop {
            // Some need others.
            let names = features.names();
            tell(&names);
            if names.is_empty() {
                return Ok(features);
            }
            let mut request = Build {
                tags: vec![words::image(&work.name)],
                platform: Some(needs.platform()).filter(|it| !it.is_empty()),
                no_cache: how == How::Anew,
                ..features.build(&context.docker, &image, user).await?
            };
            request.labels.insert(LABEL.into(), work.name.clone());
            let error = match build::image(&context, "", None, &request).await {
                Ok((new, _)) => {
                    if let Some(built) = built.filter(|built| new.as_ref() != Some(built)) {
                        // Its layers are in the new one. If something still uses it, it can stay.
                        _ = context.docker.remove_image(&built, false).await;
                    }
                    return Ok(features);
                }
                Err(error) => error,
            };
            if output.is_empty() {
                output = rows.output(&row);
            }
            // None of them can run then, and none of them is to blame.
            if cause(&error).ends_with(NO_ROOM) {
                return Err(failure(words::HAS_NO_ROOM));
            }
            // The others can still come. The cache has what was built before this one.
            let is_out = features::failed(cause(&error))
                .is_some_and(|(name, code)| features.leave_out(name, code));
            if !is_out || work.is_interrupted() {
                return Err(error);
            }
        }
    };
    let (image, text, folders) = match made.await {
        Ok(features) => {
            let folders = features.folders();
            let names = features.names();
            let text = features.problems.join(" ");
            if names.is_empty() {
                (image, text, folders)
            } else {
                let image = words::image(&work.name);
                rows.built(&row, size_of(&context, &image).await);
                if text.is_empty() {
                    stage.done(&words::added(&names));
                    return Ok(Tools { image, problem: None, folders });
                }
                (image, text, folders)
            }
        }
        Err(error) => (image, words::without_features(cause(&error)), Vec::new()),
    };
    stage.failed(None, text.clone());
    let problem = Some(Problem { text, output, ..Problem::default() });
    Ok(Tools { image, problem, folders })
}

/// The same without what the project adds to it.
async fn base(
    work: &Work,
    site: &Site,
    needs: &Needs,
    rows: &Rc<Rows>,
    how: How,
) -> Result<(String, Option<Problem>)> {
    let row = words::container(&work.name);
    let context = {
        let (rows, row) = (rows.clone(), row.clone());
        for_files(&work.heard_by(move |event| rows.notice(&event.what, Some(&row))), site)
    };
    let platform = needs.platform();
    let (request, from) = match &needs.base {
        Base::Image(name) => {
            if how == How::Anew {
                newest(&context, name, &platform).await;
            }
            image(&context, name, &platform).await?;
            return Ok((name.clone(), None));
        }
        Base::Build(recipe) => {
            let dockerfile_inline = Some(recipe.dockerfile.clone());
            let args = recipe.args.clone();
            (Build { dockerfile_inline, args, ..Build::default() }, recipe.images.clone())
        }
        Base::Dev(file) => {
            let dev = needs.dev.as_ref().expect("it says how to build this");
            let mut request = build::request(&context, &dev.project, &dev.service).await?;
            // Containers get the labels of their image, and this one is not a service of the project.
            for label in [PROJECT, SERVICE, VERSION] {
                request.labels.remove(label);
            }
            (request, vec![file.clone()])
        }
    };
    let own = words::image(&work.name);
    let is_anew = how == How::Anew;
    let mut request =
        Build { tags: vec![own.clone()], no_cache: is_anew, pull: is_anew, ..request };
    request.labels.insert(LABEL.into(), work.name.clone());
    let stage = Stage::begin(&context, StepKind::Image, words::building(&from));
    match build::image(&context, "", None, &request).await {
        Ok(_) => {
            rows.built(&row, size_of(&context, &own).await);
            stage.done(&words::built(&from));
            Ok((own, None))
        }
        Err(error) => {
            let text = words::instead(&needs.simple, cause(&error));
            stage.failed(None, text.clone());
            image(&context, &needs.simple, &platform).await?;
            let output = rows.output(&row);
            Ok((needs.simple.clone(), Some(Problem { text, output, ..Problem::default() })))
        }
    }
}

/// Waits, after the scripts of the features. One that fails is a matter of its feature, and people can
/// still work.
fn entrypoint(scripts: &[String]) -> Vec<String> {
    if scripts.is_empty() {
        return WAIT.map(String::from).to_vec();
    }
    let line = format!("{}\nexec {}", scripts.join("\n"), WAIT.join(" "));
    ["/bin/sh", "-c", &line].map(String::from).to_vec()
}

/// `${containerEnv:PATH}` in a variable means what the container has without it.
fn fill_in(own: &mut [Value], image: &Map<String, Value>) {
    const START: &str = "${containerEnv:";
    let of_image = image.get("Env").and_then(Value::as_array).into_iter().flatten();
    let known: Vec<String> =
        of_image.chain(&*own).filter_map(|it| it.as_str().map(String::from)).collect();
    let value = |name: &str| {
        let values = known.iter().filter_map(|it| it.strip_prefix(name)?.strip_prefix('='));
        values.rev().find(|value| !value.contains(START)).unwrap_or_default()
    };
    for variable in own {
        let Some(mut text) = variable.as_str().map(String::from) else { continue };
        while let Some((before, rest)) = text.split_once(START) {
            let Some((name, after)) = rest.split_once('}') else { break };
            text = format!("{before}{}{after}", value(name));
        }
        *variable = text.into();
    }
}

/// `PATH` of a container to work in. Its own programs come first.
pub fn with_tools(own: Option<&Value>, image: &Map<String, Value>) -> String {
    let own = own.and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str);
    let of_image =
        image.get("Env").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str);
    // The last one counts, and what the project says comes after what the image says.
    let path = of_image.chain(own).filter_map(|it| it.strip_prefix("PATH=")).next_back();
    format!("PATH={}:/{TOOLS}/bin", path.unwrap_or(USUAL_PATH))
}

/// They come with the page, and a real Docker does not have them.
pub async fn has_tools(context: &Context) -> Result<bool> {
    is_there(context, TOOLS_IMAGE).await
}

/// Where the volume is in the container. It can have more than the project, which is in `folder`.
pub fn top_of<'a>(site: &Site, folder: &'a str) -> &'a str {
    folder.strip_suffix(site.volume_path.trim_end_matches('/')).unwrap_or(folder)
}

/// What a container to work in has, wherever it comes from: the files, Docker, and the tools.
pub fn mounts_of(volume: &str, target: &str, has_tools: bool) -> Vec<Value> {
    let mut mounts = vec![
        json!({ "Type": "volume", "Source": volume, "Target": target }),
        json!({ "Type": "bind", "Source": SOCKET, "Target": SOCKET }),
    ];
    if has_tools {
        mounts.push(json!({
            "Type": "image",
            "Source": TOOLS_IMAGE,
            "Target": format!("/{TOOLS}"),
            "ImageOptions": { "Subpath": TOOLS },
        }));
    }
    mounts
}

/// Returns the ID.
async fn start_new(work: &Work, site: &Site, needs: &Needs, image: &str) -> Result<String> {
    let (context, name) = (&work.context, &work.name);
    let docker = &context.docker;
    let folder = match &site.folder {
        Some(folder) => folder.clone(),
        None => {
            let own = folder_with_files(work, image).await?;
            own.unwrap_or_else(|| folder_for(name))
        }
    };
    let mut labels = site.labels(name, &folder);
    let volume = match &site.volume {
        Some(volume) => {
            // Label the existing volume before container creation so wci-core enables fakeOwner on
            // the very first start; if creation is cancelled later, the volume intentionally keeps
            // the environment label so the user can still see and open or remove it.
            work.owners.take_in(name, Some((volume, labels.clone())), &[])?;
            volume.clone()
        }
        None => new_volume(work, &labels).await?,
    };
    if let Some(file) = &needs.file {
        labels.insert(CONFIGURATION.into(), file.clone());
    }
    if !needs.files.is_empty() {
        labels.insert(GIVEN_FILES.into(), json!(needs.files).to_string());
    }
    let target = top_of(site, &folder);
    let own = words::container(name);
    let dev = needs.dev.as_ref();
    let files = &for_files(context, site);
    let dev = dev.map(|dev| Alone { context: files, project: &dev.project, name: &dev.service });
    let settings = match &dev {
        Some(dev) => {
            dev.create_volumes().await?;
            let mut settings = dev.settings()?;
            check_settings(context, &mut settings)?;
            settings
        }
        None => json!({}),
    };
    let has_tools = has_tools(context).await?;
    let mounts = mounts_of(&volume, target, has_tools);
    let ours = json!({
        "Image": image,
        "Entrypoint": entrypoint(&needs.entrypoints),
        "Cmd": [],
        "WorkingDir": folder,
        // The image can have another one, for its own program.
        "StopSignal": "SIGTERM",
    });
    let mut settings = with(settings, ours);
    let fields = settings.as_object_mut().expect("it is an object");
    if fields.get("Hostname").is_none_or(|name| name == "") {
        fields.insert("Hostname".into(), own.clone().into());
    }
    let has = |variable: &String| {
        let name = variable.split_inclusive('=').next().unwrap_or_default();
        let list = fields.get("Env").and_then(Value::as_array).into_iter().flatten();
        list.filter_map(Value::as_str).any(|other| other.starts_with(name))
    };
    let mut more: Vec<String> = needs.variables.iter().filter(|it| !has(it)).cloned().collect();
    let of_image = docker.image(image).await?.details.config;
    if let Some(own) = fields.get_mut("Env").and_then(Value::as_array_mut) {
        fill_in(own, &of_image);
    }
    if has_tools {
        // For whoever comes from another terminal: `cauldron open`, `docker exec`, or an agent.
        more.push(with_tools(fields.get("Env"), &of_image));
    }
    add(fields, "Env", more.into_iter().map(Value::from));
    let all = fields.entry("Labels").or_insert_with(|| json!({}));
    *all = with(all.take(), json!(labels));
    let host = fields.entry("HostConfig").or_insert_with(|| json!({}));
    let host = host.as_object_mut().expect("it is an object");
    // Collects the programs that others have left behind.
    host.entry("Init").or_insert(true.into());
    // Somebody works here, so localhost is the same inside and outside.
    host.insert("OpenPorts".into(), true.into());
    let is_used = |mount: &Value| has_mount(host, mount["Target"].as_str().unwrap_or_default());
    let mounts = mounts.into_iter().filter(|mount| !is_used(mount)).collect::<Vec<_>>();
    add(host, "Mounts", mounts);
    let cache = cache::folder(work, image, &settings).await?;
    if let Some(cache) = &cache {
        let host = settings["HostConfig"].as_object_mut().expect("it is an object");
        add(host, "Mounts", [cache::mount(name, cache)]);
    }

    let row = Row::new(Kind::Container, &own);
    context.working(&row, "Creating");
    let platform = needs.platform();
    let id = docker.create_container(&own, &platform, &settings).await?.id;
    if let Some(dev) = &dev {
        dev.inject(&id).await?;
    }
    context.done(&row, "Created");
    work.known.records.change(name, |record| {
        (record.draft, record.has_container) = (None, true);
    });
    context.working(&row, "Starting");
    docker.start(&id).await?;
    context.done(&row, "Started");
    if let Err(error) = owner::give_empty_volumes(docker, &id, target, &volume).await {
        context.warn(words::not_given(target, cause(&error)));
    }
    Ok(id)
}

/// The same work, for what strangers have written into the files of the project. It has the limits of
/// the project, and nothing that only Cauldron can do.
fn for_files(context: &Context, site: &Site) -> Context {
    let mut context = context.clone();
    if let Some(volume) = &site.volume {
        context.docker = context.docker.for_files(&("volume", volume.clone()));
    }
    context
}

/// Cauldron itself makes the container to work in, and can give it more than others have. So what
/// the files of the project ask for has the usual limits here.
fn check_settings(context: &Context, settings: &mut Value) -> Result<()> {
    if let Some(labels) = settings.get_mut("Labels").and_then(Value::as_object_mut) {
        let is_ours = |name: &&String| name.starts_with(OWN_LABELS);
        let ours: Vec<String> = labels.keys().filter(is_ours).cloned().collect();
        labels.retain(|name, _| !name.starts_with(OWN_LABELS));
        if !ours.is_empty() {
            context.warn(words::not_theirs(&ours.join(", ")));
        }
    }
    let host = &settings["HostConfig"];
    let list = |name: &str| host[name].as_array().into_iter().flatten();
    let binds = list("Binds").filter_map(|bind| bind.as_str()?.split(':').next());
    let mounts = list("Mounts").filter_map(|mount| mount["Source"].as_str());
    match binds.chain(mounts).find(|source| !is_of_project(source)) {
        Some(source) => Err(failure(words::not_from_files(source))),
        None => Ok(()),
    }
}

/// Volumes of others are refused later, by the engine. Those with a dot are Cauldron's own: the files
/// of the host, with the logins of the person.
fn is_of_project(source: &str) -> bool {
    if source == SOCKET {
        return true;
    }
    // It could lead out of a volume again.
    if source.split('/').any(|part| part == "..") {
        return false;
    }
    let volume = if source.starts_with('/') {
        split_path(source).map(|(volume, _)| volume)
    } else {
        Some(source)
    };
    volume.is_some_and(|volume| !volume.starts_with('.'))
}

/// An object with the fields of both. The second one counts.
fn with(mut one: Value, other: Value) -> Value {
    if let (Some(one), Value::Object(other)) = (one.as_object_mut(), other) {
        one.extend(other);
    }
    one
}

/// Adds to a list that can be missing.
fn add(fields: &mut Map<String, Value>, name: &str, more: impl IntoIterator<Item = Value>) {
    let list = fields.entry(name).or_insert_with(|| json!([]));
    if !list.is_array() {
        *list = json!([]);
    }
    list.as_array_mut().expect("it is one now").extend(more);
}

/// Whether the settings of a container already have something at this path.
fn has_mount(host: &Map<String, Value>, target: &str) -> bool {
    let list = |name: &str| host.get(name).and_then(Value::as_array).into_iter().flatten();
    let mounts = list("Mounts").filter_map(|mount| mount["Target"].as_str());
    // `SOURCE:TARGET:OPTIONS`
    let binds = list("Binds").filter_map(|bind| bind.as_str()?.split(':').nth(1));
    mounts.chain(binds).any(|it| it.trim_end_matches('/') == target.trim_end_matches('/'))
}

/// The working directory of an image, if it already has files there. Then they are what somebody wants
/// to work on, and the volume gets them.
async fn folder_with_files(work: &Work, image: &str) -> Result<Option<String>> {
    let docker = &work.context.docker;
    let config = docker.image(image).await?.details.config;
    let folder = config.get("WorkingDir").and_then(Value::as_str).unwrap_or_default();
    if matches!(folder, "" | "/") {
        return Ok(None);
    }
    // It never starts, so it does not matter which programs the image has.
    let settings = json!({ "Image": image, "Cmd": WAIT, "Labels": { helper::LABEL: work.name } });
    let id = docker.create_container("", "", &settings).await?.id;
    let files = docker.folder(&("container", id), folder).await;
    helper::remove(docker, &work.name).await?;
    match files {
        Ok(files) => {
            let has_files = files.iter().any(|file| file.kind == FileType::File);
            Ok(has_files.then(|| folder.to_string()))
        }
        Err(error) if is_missing(&error) => Ok(None),
        Err(error) => Err(error),
    }
}
