//! Suspend, periodic checkpoint, and Resume integration for the engine.
//!
//! With the engine and guests frozen, serialize the engine, then flush the journal and logs.
//! Periodic checkpoints release guests before publication, while manual Suspend keeps them frozen.
//!
//! Resume keeps guests frozen until validation, reattachment of every live program by run and
//! PID, and journal adoption succeed. Individually paused containers stay paused.

use crate::container::{Container, Definition, Phase, State};
use crate::exec::{Exec, ExecPhase, KeptExec};
use crate::history::History;
use crate::host::{
    BeginCheckpoint, CheckpointRefusal, Host, Mount, PreparedCheckpoint, Process, PublishedPort,
    RestoredCheckpoint, RestoredRun, Runtime, RuntimeError, SavedCheckpoint,
};
use crate::life::Stillness;
use crate::networks::{Endpoint, Network, NetworkDefinition};
use crate::project::{self, Project};
use crate::running::{KeptProgram, Running};
use crate::volumes::{Volume, VolumeDefinition};
use crate::{Engine, Settings, Time};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::time::Duration;

/// Version of the serialized engine checkpoint payload embedded inside the machine's atomic
/// checkpoint generation. Any mismatch causes Resume to refuse cleanly without mutating live files.
pub const ENGINE_CHECKPOINT_FORMAT_VERSION: u32 = 1;

/// Journal key prefixes reconciled atomically when resuming from a checkpoint.
const JOURNAL_KINDS: [&str; 6] = ["container", "state", "network", "volume", "project", "history"];

/// Controls how [`Engine::open_with_mode`] initializes the engine.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum StartMode {
    /// Standard cold/fresh startup: runs `restore_containers()` and keeps latest disk files intact.
    #[default]
    Fresh,
    /// Resume from the latest complete matching checkpoint BEFORE touching live files or journal.
    Resume { expected_generation: Option<u64> },
}

/// One dirty named or untitled editor working copy bound to a checkpoint generation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptEditorCopy {
    /// Owning view ID when serialized in `restorable` (optional in `views[].copies`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_id: Option<String>,
    pub id: String,
    pub revision: u64,
    pub untitled: bool,
    /// Optional immutable key inside the ONE editor backup store (scoped so a newer revision, a
    /// reused revision after reopen, or a second view editing the same URI/untitled ID never
    /// overwrites an earlier committed backup).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backup_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub byte_length: Option<u64>,
}

/// Confirmed backup state from one editor view for a specific Suspend barrier request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptEditorView {
    pub view_id: String,
    pub request_id: String,
    pub copies: Vec<KeptEditorCopy>,
}

/// Multi-view editor backup manifest atomically bound to the checkpoint's disk generation,
/// guest memory, and terminal position inside [`EngineCheckpoint`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptEditorBackups {
    pub barrier_request_id: String,
    pub captured_at: u64,
    pub views: Vec<KeptEditorView>,
    /// Persisted restorable backups in the ONE store not currently open in any live view.
    /// `None` on a `views: []` periodic checkpoint preserves prior committed backups rather than
    /// silently discarding closed-editor restorable buffers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restorable: Option<Vec<KeptEditorCopy>>,
}

/// Typed outcome reported by [`Engine::open_with_mode`] so callers never misrepresent a fallback or
/// failed restore as a successful resume.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum OpenOutcome {
    #[serde(rename = "fresh-cold")]
    FreshCold,
    #[serde(rename = "fresh-no-checkpoint")]
    FreshNoCheckpoint {
        reason: String,
    },
    Resumed {
        generation: u64,
        saved_at: u64,
        pause: f64,
        lost_runs: Vec<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        editor_backups: Option<KeptEditorBackups>,
    },
    #[serde(rename = "conflict-disk-newer")]
    ConflictDiskNewer {
        generation: u64,
        saved_at: u64,
        reason: String,
    },
    Incompatible {
        generation: u64,
        reason: String,
    },
    Failed {
        reason: String,
    },
}

/// Complete engine runtime state committed inside one atomic machine checkpoint generation.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EngineCheckpoint {
    pub format_version: u32,
    pub engine_id: String,
    #[serde(default)]
    pub engine_generation: u64,
    pub saved_at: Time,
    pub containers: Vec<KeptContainer>,
    pub execs: Vec<KeptExec>,
    pub networks: Vec<KeptNetwork>,
    pub volumes: Vec<KeptVolume>,
    pub projects: Vec<KeptProject>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub editor_backups: Option<KeptEditorBackups>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeptContainer {
    pub id: String,
    pub definition: Definition,
    pub state: State,
    /// `State.pid` is `#[serde(skip)]` for the cold journal, so carry it explicitly here.
    pub pid: u32,
    pub ports: Vec<PublishedPort>,
    pub given: Vec<Mount>,
    pub delay_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub program: Option<KeptProgram>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeptNetwork {
    pub id: String,
    pub definition: NetworkDefinition,
    pub endpoints: BTreeMap<String, Endpoint>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeptVolume {
    pub name: String,
    pub definition: VolumeDefinition,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KeptProject {
    pub id: String,
    pub record: project::Record,
    pub history: History,
}

type ContainerRun<H> = (Rc<Container<H>>, Rc<crate::engine::ProcessOf<H>>);
type ExecRun<H> = (Rc<Exec<H>>, Rc<crate::engine::ProcessOf<H>>);

struct PreparedRestore<H: Host> {
    container_runs: Vec<ContainerRun<H>>,
    exec_runs: Vec<ExecRun<H>>,
}

impl EngineCheckpoint {
    fn decode(
        restored: &RestoredCheckpoint,
        expected_generation: Option<u64>,
    ) -> Result<Self, CheckpointRefusal> {
        let incompatible =
            |reason| CheckpointRefusal::Incompatible { generation: restored.generation, reason };
        let damaged = |reason| CheckpointRefusal::Damaged { reason };
        if expected_generation.is_some_and(|expected| expected != restored.generation) {
            return Err(incompatible("The checkpoint generation changed".into()));
        }
        let bytes = restored
            .engine
            .as_deref()
            .ok_or_else(|| incompatible("The saved checkpoint has no engine state".into()))?;
        let checkpoint: Self = serde_json::from_slice(bytes)
            .map_err(|error| damaged(format!("The saved engine checkpoint is damaged: {error}")))?;
        if checkpoint.format_version != ENGINE_CHECKPOINT_FORMAT_VERSION {
            return Err(incompatible(format!(
                "Checkpoint engine format {} does not match {}",
                checkpoint.format_version, ENGINE_CHECKPOINT_FORMAT_VERSION
            )));
        }
        if !restored.lost.is_empty() {
            return Err(damaged("The checkpoint is missing running programs".into()));
        }
        checkpoint.validate_programs(&restored.containers, &restored.runs).map_err(damaged)?;
        if let Some(backups) = &checkpoint.editor_backups {
            validate_editor_backups_structure(backups).map_err(damaged)?;
        }
        Ok(checkpoint)
    }

    /// A run must belong to exactly one container main program or exec in both copies.
    /// The kernel can evict idle containers, so only live containers must be resident.
    fn validate_programs(&self, containers: &[String], runs: &[RestoredRun]) -> Result<(), String> {
        let resident: BTreeSet<_> = containers.iter().map(String::as_str).collect();
        let mut owners = BTreeMap::new();
        let mut programs = BTreeMap::new();
        if resident.len() != containers.len() {
            return Err("Duplicate container in machine checkpoint".into());
        }
        for run in runs {
            if programs.insert(run.run, (run.container.as_str(), run.pid)).is_some() {
                return Err(format!("Duplicate checkpoint run {}", run.run));
            }
        }
        let mut account =
            |id: &str, pid: u32, live: bool, program: Option<KeptProgram>| match program {
                None if !live => Ok(()),
                Some(kept)
                    if live
                        && pid != 0
                        && kept.pid == pid
                        && kept.run != 0
                        && programs.remove(&kept.run) == Some((id, pid)) =>
                {
                    Ok(())
                }
                _ => Err(format!("Checkpoint process mismatch in container {id}, PID {pid}")),
            };
        for container in &self.containers {
            let id = container.id.as_str();
            if matches!(container.state.phase, Phase::Restarting | Phase::Removing)
                || container.state.is_restarting
            {
                return Err("Container restart or removal in progress".into());
            }
            let live = matches!(container.state.phase, Phase::Running | Phase::Paused);
            if id.is_empty() || owners.insert(id, live).is_some() || live && !resident.contains(id)
            {
                return Err(format!("Checkpoint container mismatch for {id}"));
            }
            account(id, container.pid, live, container.program)?;
        }
        if resident.iter().any(|id| !owners.contains_key(id)) {
            return Err("Unknown container in machine checkpoint".into());
        }
        let mut exec_ids = BTreeSet::new();
        for exec in &self.execs {
            let live = exec.phase == ExecPhase::Running;
            let owner = owners.get(exec.container.as_str());
            if exec.id.is_empty()
                || !exec_ids.insert(&exec.id)
                || exec.phase == ExecPhase::Starting
                || owner.is_none()
                || live && owner != Some(&true)
            {
                return Err(format!("Invalid checkpoint exec {}", exec.id));
            }
            account(&exec.container, exec.pid, live, exec.program)?;
        }
        if let Some(run) = programs.keys().next() {
            return Err(format!("Unclaimed checkpoint run {run}"));
        }
        Ok(())
    }
}

impl<H: Host> Engine<H> {
    /// A refused Resume returns no engine. Starting fresh is a separate choice.
    pub async fn open_with_mode(
        host: H,
        settings: Settings,
        mode: StartMode,
    ) -> Result<(Option<Self>, OpenOutcome), String> {
        match mode {
            StartMode::Fresh => {
                let engine = Engine::open(host, settings).await?;
                let has_existing = !engine.containers.borrow().is_empty()
                    || !engine.volumes.borrow().is_empty()
                    || !engine.projects.borrow().is_empty();
                let outcome = if has_existing {
                    OpenOutcome::FreshNoCheckpoint { reason: "Started fresh".into() }
                } else {
                    OpenOutcome::FreshCold
                };
                Ok((Some(engine), outcome))
            }
            StartMode::Resume { expected_generation } => {
                let restored = match host.runtime().restore_checkpoint(expected_generation).await {
                    Ok(restored) => restored,
                    Err(RuntimeError::Checkpoint(refusal)) => {
                        return Ok((None, outcome_of_refusal(refusal)));
                    }
                    Err(error) => {
                        return Ok((None, OpenOutcome::Failed { reason: error.message() }));
                    }
                };
                let checkpoint = match EngineCheckpoint::decode(&restored, expected_generation) {
                    Ok(checkpoint) => checkpoint,
                    Err(refusal) => return Self::refuse_restore(&host, refusal).await,
                };
                let restored_editor_backups = checkpoint.editor_backups.clone();
                let opening = Engine::open_without_restore(host, settings, &checkpoint.engine_id);
                let engine = match opening.await {
                    Ok(engine) => engine,
                    Err(reason) => return Ok((None, OpenOutcome::Failed { reason })),
                };
                let prepared = match engine.prepare_checkpoint_adoption(checkpoint).await {
                    Ok(prepared) => prepared,
                    Err(reason) => {
                        let refusal = CheckpointRefusal::Damaged { reason };
                        return Self::refuse_restore(&engine.host, refusal).await;
                    }
                };
                if let Err(error) = engine.host.runtime().finish_restore().await {
                    let refusal = CheckpointRefusal::Damaged { reason: error.message() };
                    return Self::refuse_restore(&engine.host, refusal).await;
                }

                engine.activate_restored(prepared);
                let outcome = OpenOutcome::Resumed {
                    generation: restored.generation,
                    saved_at: restored.saved_at,
                    pause: restored.pause,
                    lost_runs: restored.lost,
                    editor_backups: restored_editor_backups,
                };
                Ok((Some(engine), outcome))
            }
        }
    }

    async fn refuse_restore(
        host: &H,
        refusal: CheckpointRefusal,
    ) -> Result<(Option<Self>, OpenOutcome), String> {
        let outcome = match host.runtime().abort_restore().await {
            Ok(()) => outcome_of_refusal(refusal),
            Err(error) => OpenOutcome::Failed {
                reason: format!("{}. Restore abort failed: {}", refusal.message(), error.message()),
            },
        };
        Ok((None, outcome))
    }

    /// Manual Suspend without editor backup manifest metadata (engine-only callers).
    pub async fn suspend(&self) -> Result<SavedCheckpoint, String> {
        self.suspend_with_backups(None).await
    }

    /// Suspend with confirmed editor backups. Reject stale acknowledgements before capture.
    pub async fn suspend_with_backups(
        &self,
        editor_backups: Option<KeptEditorBackups>,
    ) -> Result<SavedCheckpoint, String> {
        let _turn = self.suspend_turn.lock().await;
        if self.is_suspended.get() {
            return Err("Cauldron is already suspended".into());
        }
        let editor_backups = self.editor_backups_for_save(editor_backups)?;
        let still = self
            .hold_for_checkpoint()
            .await
            .map_err(|what| format!("Cannot suspend while {what}"))?;
        let options = BeginCheckpoint {
            freeze: true,
            unless_still: None,
            engine_format_version: ENGINE_CHECKPOINT_FORMAT_VERSION,
        };
        let Some(prepared) = self
            .host
            .runtime()
            .begin_checkpoint(&options)
            .await
            .map_err(|error| error.message())?
        else {
            return Err("The machine did not prepare a checkpoint".into());
        };
        let saved = self.commit_prepared(prepared, editor_backups).await?;
        self.is_suspended.set(true);
        still.keep_held();
        Ok(saved)
    }

    /// Optional periodic checkpoint without editor backup manifest metadata (engine-only callers).
    pub async fn checkpoint(&self) -> Result<Option<SavedCheckpoint>, String> {
        self.checkpoint_with_backups(None).await
    }

    /// Skip a busy engine. If guests are idle, engine or editor changes still require a save.
    pub async fn checkpoint_with_backups(
        &self,
        editor_backups: Option<KeptEditorBackups>,
    ) -> Result<Option<SavedCheckpoint>, String> {
        let _turn = self.suspend_turn.lock().await;
        if self.is_suspended.get() {
            return Ok(None);
        }
        let editor_backups = self.editor_backups_for_save(editor_backups)?;
        let Ok(_still) = self.hold_for_checkpoint().await else {
            return Ok(None);
        };
        let engine_dirty = self.engine_generation.get() != self.last_saved_engine_generation.get();
        let editor_dirty = editor_backups.as_ref().is_some_and(|incoming| {
            self.last_saved_editor_backups.borrow().as_ref().is_none_or(|saved| {
                incoming != saved
                    && canonical_editor_state(incoming) != canonical_editor_state(saved)
            })
        });
        let unless_still =
            if engine_dirty || editor_dirty { None } else { self.last_cpu_time.get() };
        let options = BeginCheckpoint {
            freeze: false,
            unless_still,
            engine_format_version: ENGINE_CHECKPOINT_FORMAT_VERSION,
        };
        let Some(prepared) = self
            .host
            .runtime()
            .begin_checkpoint(&options)
            .await
            .map_err(|error| error.message())?
        else {
            return Ok(None);
        };
        self.commit_prepared(prepared, editor_backups).await.map(Some)
    }

    async fn hold_for_checkpoint(&self) -> Result<Stillness, String> {
        // A mutation can need another request to finish, e.g. a stop waiting for kill.
        // Bound only the drain. Once capture starts the hold must last through publication.
        let still = self
            .within(Duration::from_secs(1), self.life.hold())
            .await
            .ok_or_else(|| "a request is in progress".to_owned())?;
        if let Some(what) = self.doing() {
            return Err(what);
        }
        Ok(still)
    }

    async fn commit_prepared(
        &self,
        prepared: PreparedCheckpoint,
        editor_backups: Option<KeptEditorBackups>,
    ) -> Result<SavedCheckpoint, String> {
        let runtime = self.host.runtime();
        // Changes after serialization (e.g. a terminal attach with a new size) still need saving.
        let generation = self.engine_generation.get();
        let result = async {
            let bytes = self.serialize_checkpoint(&prepared, editor_backups.clone())?;
            self.flush_for_checkpoint()?;
            runtime.commit_checkpoint(prepared.id, &bytes).await.map_err(|error| error.message())
        }
        .await;
        match result {
            Ok(saved) => {
                self.record_committed_editor_backups(editor_backups.as_ref());
                self.last_cpu_time.set(Some(saved.cpu_time));
                self.last_saved_engine_generation.set(generation);
                Ok(saved)
            }
            Err(reason) => match runtime.abort_checkpoint(prepared.id).await {
                Ok(()) => Err(reason),
                Err(error) => {
                    Err(format!("{reason}. Checkpoint abort failed: {}", error.message()))
                }
            },
        }
    }

    /// An engine-only save has no new acknowledgement. Keep the prior one intact, including
    /// its original barrier and timestamp. An explicit restorable list (even empty) replaces it.
    fn editor_backups_for_save(
        &self,
        editor_backups: Option<KeptEditorBackups>,
    ) -> Result<Option<KeptEditorBackups>, String> {
        let previous = self.last_saved_editor_backups.borrow();
        let Some(mut backups) = editor_backups else {
            return Ok(previous.clone());
        };
        validate_editor_backups(
            &backups,
            &self.seen_backup_barriers.borrow(),
            previous.as_ref().map(|saved| saved.captured_at),
        )?;
        let Some(saved) = previous.as_ref().filter(|_| backups.restorable.is_none()) else {
            return Ok(Some(backups));
        };
        let (prev_views, prev_restorable) = canonical_editor_state(saved);
        let open_views: BTreeSet<&str> =
            backups.views.iter().map(|view| view.view_id.as_str()).collect();
        let open_copy_scopes: BTreeSet<(&str, &str)> = backups
            .views
            .iter()
            .flat_map(|view| {
                view.copies.iter().map(move |copy| (view.view_id.as_str(), copy.id.as_str()))
            })
            .collect();
        let open_backup_keys: BTreeSet<&str> = backups
            .views
            .iter()
            .flat_map(|view| view.copies.iter().filter_map(|copy| copy.backup_key.as_deref()))
            .collect();

        let mut carried = Vec::new();
        for (prev_view_id, prev_copies) in prev_views {
            if open_views.contains(prev_view_id.as_str()) {
                continue;
            }
            for mut copy in prev_copies {
                if copy.view_id.is_none() {
                    copy.view_id = Some(prev_view_id.clone());
                }
                carried.push(copy);
            }
        }
        for copy in prev_restorable {
            let reopened_by_key =
                copy.backup_key.as_deref().is_some_and(|key| open_backup_keys.contains(key));
            let reopened_by_scope = copy
                .view_id
                .as_deref()
                .is_some_and(|view_id| open_copy_scopes.contains(&(view_id, copy.id.as_str())));
            if !reopened_by_key && !reopened_by_scope {
                carried.push(copy);
            }
        }
        if !carried.is_empty() {
            carried.sort_by(sort_editor_copy);
            carried.dedup();
            backups.restorable = Some(carried);
        }
        Ok(Some(backups))
    }

    fn record_committed_editor_backups(&self, editor_backups: Option<&KeptEditorBackups>) {
        if let Some(backups) = editor_backups {
            self.seen_backup_barriers.borrow_mut().insert(backups.barrier_request_id.clone());
            *self.last_saved_editor_backups.borrow_mut() = Some(backups.clone());
        }
    }

    pub fn is_suspended(&self) -> bool {
        self.is_suspended.get()
    }

    fn flush_for_checkpoint(&self) -> Result<(), String> {
        self.journal.flush().map_err(|error| error.to_string())?;
        for container in self.containers.borrow().values() {
            container.log.flush().map_err(|error| error.to_string())?;
        }
        Ok(())
    }

    fn serialize_checkpoint(
        &self,
        prepared: &PreparedCheckpoint,
        editor_backups: Option<KeptEditorBackups>,
    ) -> Result<Vec<u8>, String> {
        let containers = self
            .containers
            .borrow()
            .values()
            .filter(|container| container.is_ready.get())
            .map(|container| {
                let state = container.state.borrow().clone();
                let pid = state.pid;
                let program =
                    container.process.borrow().as_ref().map(|process| KeptProgram::new(process));
                KeptContainer {
                    id: container.id.clone(),
                    definition: (*container.definition()).clone(),
                    state,
                    pid,
                    ports: container.ports.borrow().clone(),
                    given: container.given.borrow().clone(),
                    delay_ms: container.delay.get().as_millis() as u64,
                    program,
                }
            })
            .collect();

        let execs = self.execs.borrow().values().map(|exec| exec.snapshot()).collect();

        let networks = self
            .networks
            .borrow()
            .values()
            .map(|network| KeptNetwork {
                id: network.id.clone(),
                definition: network.definition.clone(),
                endpoints: network.endpoints.borrow().clone(),
            })
            .collect();

        let volumes = self
            .volumes
            .borrow()
            .values()
            .map(|volume| KeptVolume {
                name: volume.name.clone(),
                definition: volume.definition.clone(),
            })
            .collect();

        let projects = self
            .projects
            .borrow()
            .values()
            .map(|project| KeptProject {
                id: project.id.clone(),
                record: project.record(),
                history: project.history_snapshot(),
            })
            .collect();

        let checkpoint = EngineCheckpoint {
            format_version: ENGINE_CHECKPOINT_FORMAT_VERSION,
            engine_id: self.id.clone(),
            engine_generation: self.engine_generation.get(),
            saved_at: self.now(),
            containers,
            execs,
            networks,
            volumes,
            projects,
            editor_backups,
        };
        checkpoint.validate_programs(&prepared.containers, &prepared.runs)?;
        serde_json::to_vec(&checkpoint)
            .map_err(|error| format!("Could not encode engine checkpoint: {error}"))
    }

    async fn reattach(&self, kept: KeptProgram) -> Result<Rc<crate::engine::ProcessOf<H>>, String> {
        let process =
            self.host.runtime().program(kept.run, kept.pid).await.map_err(|error| {
                format!("Could not reattach run {}: {}", kept.run, error.message())
            })?;
        if process.run() != kept.run || process.pid() != kept.pid {
            return Err(format!("The machine returned a different process for run {}", kept.run));
        }
        Ok(Rc::new(Running::new(process, kept.received)))
    }

    async fn prepare_checkpoint_adoption(
        &self,
        checkpoint: EngineCheckpoint,
    ) -> Result<PreparedRestore<H>, String> {
        let networks: BTreeMap<_, _> = checkpoint
            .networks
            .into_iter()
            .map(|it| Network::restore_with_endpoints(it.id, it.definition, it.endpoints))
            .collect();
        let volumes: BTreeMap<_, _> = checkpoint
            .volumes
            .into_iter()
            .map(|it| Volume::restore((it.name, it.definition)))
            .collect();
        let projects: BTreeMap<_, _> = checkpoint
            .projects
            .into_iter()
            .map(|it| (it.id.clone(), Project::restore(it.id, it.record, it.history)))
            .collect();

        let mut container_runs = Vec::new();
        let mut containers = BTreeMap::new();
        for kept in checkpoint.containers {
            let mut state = kept.state;
            state.pid = kept.pid;
            let container = Container::new(kept.id.clone(), kept.definition, state);
            *container.ports.borrow_mut() = kept.ports;
            *container.given.borrow_mut() = kept.given;
            container.delay.set(Duration::from_millis(kept.delay_ms));
            container.is_ready.set(true);
            if let Some(program) = kept.program {
                container.log.open(self.host.storage()).await.map_err(|error| error.to_string())?;
                container.log.start_run();
                container_runs.push((container.clone(), self.reattach(program).await?));
            }
            containers.insert(kept.id, container);
        }

        let mut exec_runs = Vec::new();
        let mut execs = BTreeMap::new();
        for kept in checkpoint.execs {
            let container = containers
                .get(&kept.container)
                .cloned()
                .ok_or_else(|| format!("Missing container for checkpoint exec {}", kept.id))?;
            let program = kept.program;
            let exec = Exec::restore(kept, container);
            if let Some(program) = program {
                exec_runs.push((exec.clone(), self.reattach(program).await?));
            }
            execs.insert(exec.id.clone(), exec);
        }

        drop(self.networks.replace(networks));
        drop(self.volumes.replace(volumes));
        drop(self.projects.replace(projects));
        drop(self.containers.replace(containers));
        drop(self.execs.replace(execs));

        self.create_default_networks().map_err(|error| error.message)?;
        self.reconcile_journal()?;
        self.engine_generation.set(checkpoint.engine_generation);
        self.last_saved_engine_generation.set(checkpoint.engine_generation);
        self.record_committed_editor_backups(checkpoint.editor_backups.as_ref());

        Ok(PreparedRestore { container_runs, exec_runs })
    }

    fn activate_restored(&self, prepared: PreparedRestore<H>) {
        for (container, process) in prepared.container_runs {
            *container.process.borrow_mut() = Some(process.clone());
            self.supervise_in_background(&container, process);
            self.forget_before_in_background(&container);
            self.check_health_in_background(&container);
        }
        for (exec, process) in prepared.exec_runs {
            exec.attach_restored(process.clone());
            let (engine, exec) = (self.for_itself(), exec.clone());
            self.spawn(async move {
                engine.finish_exec(&exec, &process, async |_| {}).await;
            });
        }
        self.terminals.add();
        self.serve_sockets();
    }

    fn reconcile_journal(&self) -> Result<(), String> {
        let mut entries: Vec<(String, Value)> = Vec::new();
        let mut add = |kind: &str, id: &str, value: serde_json::Result<Value>| {
            let value = value.expect("definitions are always valid JSON");
            entries.push((format!("{kind}/{id}"), value));
        };
        for (id, container) in &*self.containers.borrow() {
            add("container", id, serde_json::to_value(&*container.definition()));
            add("state", id, serde_json::to_value(&*container.state.borrow()));
        }
        for (id, network) in &*self.networks.borrow() {
            add("network", id, serde_json::to_value(&network.definition));
        }
        for (name, volume) in &*self.volumes.borrow() {
            add("volume", name, serde_json::to_value(&volume.definition));
        }
        for (id, project) in &*self.projects.borrow() {
            add("project", id, serde_json::to_value(project.record()));
            add("history", id, serde_json::to_value(project.history_snapshot()));
        }
        self.journal.replace(&JOURNAL_KINDS, entries).map_err(|error| error.to_string())
    }
}

fn sort_editor_copy(a: &KeptEditorCopy, b: &KeptEditorCopy) -> std::cmp::Ordering {
    a.view_id
        .cmp(&b.view_id)
        .then_with(|| a.id.cmp(&b.id))
        .then_with(|| a.backup_key.cmp(&b.backup_key))
        .then_with(|| a.revision.cmp(&b.revision))
        .then_with(|| a.sha256.cmp(&b.sha256))
}

type CanonicalEditorState = (Vec<(String, Vec<KeptEditorCopy>)>, Vec<KeptEditorCopy>);

fn canonical_editor_state(backups: &KeptEditorBackups) -> CanonicalEditorState {
    let mut views: Vec<(String, Vec<KeptEditorCopy>)> = backups
        .views
        .iter()
        .map(|view| {
            let mut copies = view.copies.clone();
            copies.sort_by(sort_editor_copy);
            (view.view_id.clone(), copies)
        })
        .collect();
    views.sort_by(|a, b| a.0.cmp(&b.0));
    let mut restorable = backups.restorable.clone().unwrap_or_default();
    restorable.sort_by(sort_editor_copy);
    (views, restorable)
}

fn validate_editor_backups_structure(backups: &KeptEditorBackups) -> Result<(), String> {
    if backups.barrier_request_id.trim().is_empty() {
        return Err("Stale or invalid editor backup acknowledgement: empty barrierRequestId".into());
    }
    if backups.captured_at == 0 {
        return Err("Stale or invalid editor backup acknowledgement: missing capturedAt".into());
    }
    let mut seen_views = BTreeSet::new();
    for view in &backups.views {
        if view.view_id.trim().is_empty() {
            return Err("Invalid editor backup acknowledgement: empty viewId".into());
        }
        if !seen_views.insert(view.view_id.as_str()) {
            return Err(format!(
                "Invalid editor backup acknowledgement: duplicate viewId {}",
                view.view_id
            ));
        }
        if view.request_id != backups.barrier_request_id {
            return Err(format!(
                "Stale editor backup acknowledgement: view {} requestId {} does not match barrier {}",
                view.view_id, view.request_id, backups.barrier_request_id
            ));
        }
        let mut seen_copies = BTreeSet::new();
        for copy in &view.copies {
            if let Some(ref view_id) = copy.view_id
                && view_id.trim().is_empty()
            {
                return Err(format!(
                    "Invalid editor backup acknowledgement: empty copy viewId in view {}",
                    view.view_id
                ));
            }
            if copy.id.trim().is_empty() {
                return Err(format!(
                    "Invalid editor backup acknowledgement: empty copy id in view {}",
                    view.view_id
                ));
            }
            if let Some(ref key) = copy.backup_key
                && key.trim().is_empty()
            {
                return Err(format!(
                    "Invalid editor backup acknowledgement: empty backupKey in view {}",
                    view.view_id
                ));
            }
            if !seen_copies.insert(copy.id.as_str()) {
                return Err(format!(
                    "Invalid editor backup acknowledgement: duplicate copy {} in view {}",
                    copy.id, view.view_id
                ));
            }
        }
    }
    if let Some(ref restorable) = backups.restorable {
        let mut seen_restorable = BTreeSet::new();
        for copy in restorable {
            if let Some(ref view_id) = copy.view_id
                && view_id.trim().is_empty()
            {
                return Err(
                    "Invalid editor backup acknowledgement: empty restorable copy viewId".into()
                );
            }
            if copy.id.trim().is_empty() {
                return Err(
                    "Invalid editor backup acknowledgement: empty restorable copy id".into()
                );
            }
            if let Some(ref key) = copy.backup_key
                && key.trim().is_empty()
            {
                return Err(
                    "Invalid editor backup acknowledgement: empty restorable backupKey".into()
                );
            }
            if !seen_restorable.insert((
                copy.view_id.as_deref(),
                copy.id.as_str(),
                copy.backup_key.as_deref(),
            )) {
                return Err(format!(
                    "Invalid editor backup acknowledgement: duplicate restorable copy {}",
                    copy.id
                ));
            }
        }
    }
    Ok(())
}

fn validate_editor_backups(
    backups: &KeptEditorBackups,
    seen_barriers: &BTreeSet<String>,
    last_captured_at: Option<u64>,
) -> Result<(), String> {
    validate_editor_backups_structure(backups)?;
    if seen_barriers.contains(&backups.barrier_request_id) {
        return Err(format!(
            "Stale editor backup acknowledgement: barrier {} was already committed",
            backups.barrier_request_id
        ));
    }
    if let Some(previous) = last_captured_at
        && backups.captured_at < previous
    {
        return Err(format!(
            "Stale editor backup acknowledgement: capturedAt {} predates {}",
            backups.captured_at, previous
        ));
    }
    Ok(())
}

fn outcome_of_refusal(refusal: CheckpointRefusal) -> OpenOutcome {
    match refusal {
        CheckpointRefusal::None => {
            OpenOutcome::FreshNoCheckpoint { reason: "No saved checkpoint is available".into() }
        }
        CheckpointRefusal::DiskNewer { generation, saved_at, reason } => {
            OpenOutcome::ConflictDiskNewer { generation, saved_at, reason }
        }
        CheckpointRefusal::Incompatible { generation, reason } => {
            OpenOutcome::Incompatible { generation, reason }
        }
        CheckpointRefusal::Damaged { reason } => OpenOutcome::Failed { reason },
    }
}
