//! Everything that runs at one moment, for the live view: `/cauldron/v1/machine`.

use crate::api::{ApiError, JSON, Response, Result, json_line};
use crate::host::{Clock, ImageStore, LivePicture, LiveProcess, Runtime, RuntimeError};
use crate::images::StoredImage;
use crate::query::Query;
use crate::stats::command_of;
use crate::{Engine, Host};
use futures::stream::{self, StreamExt};
use serde_json::json;
use std::time::Duration;
use wci_api::machine::{
    Machine, MachineChange, MachineContainer, MachineLimits, MachineMemory, MachineProcess,
    ProcessState, SpaceChange,
};

/// In milliseconds. Every line asks for everything that runs, and the machine stops to take note
/// of what happens if nobody asks for too long.
const INTERVALS: std::ops::RangeInclusive<u64> = 50..=10_000;
const USUAL_INTERVAL: u64 = 250;

/// In bytes. Cauldron's own files need a part of it.
const LEAST_DISK: f64 = 1e9;
const MIB: u64 = 1 << 20;
const LIMITS_KEY: &str = "limits/machine";

pub(crate) enum LimitRequest {
    Read,
    Set(String),
    Reset,
}

impl<H: Host> Engine<H> {
    pub(crate) fn resources(&self) -> MachineLimits {
        self.configured_limits
            .get()
            .unwrap_or(MachineLimits { cpus: self.machine.cpus, memory: self.machine.memory })
    }

    pub(crate) async fn machine_limits(&self, request: LimitRequest) -> Result<Response> {
        if self.asker().container.is_some() || self.asker().project.is_some() {
            return Err(ApiError::forbidden(
                "Resource limits require access to Cauldron Settings.",
            ));
        }
        // Several windows can change the same pair. Keep the runtime and journal in order.
        let _lock = self.changing_limits.lock().await;
        let MachineLimits { cpus, memory } = match request {
            LimitRequest::Set(body) => return self.set_limits(&body).await,
            LimitRequest::Reset if self.configured_limits.get().is_some() => {
                self.reset_limits().await?;
                self.resources()
            }
            LimitRequest::Read | LimitRequest::Reset => {
                self.host.runtime().machine_limits().await?
            }
        };
        // The same pair can be the machine's initial size or an enforced budget.
        let configured = self.configured_limits.get().is_some();
        let status = json!({ "cpus": cpus, "memory": memory, "configured": configured });
        Ok(Response::json(200, &status))
    }

    async fn reset_limits(&self) -> Result<()> {
        // After lifting the budget, allocations could make it impossible to reapply.
        // Leave it in effect until the deletion is durable.
        self.journal.remove(LIMITS_KEY)?;
        let result = match self.journal.flush() {
            Ok(()) => self.apply_limits(None).await,
            Err(error) => Err(error.into()),
        };
        if let Err(error) = result {
            self.restore_saved_limits(self.configured_limits.get())?;
            return Err(error);
        }
        self.note_engine_change();
        Ok(())
    }

    async fn set_limits(&self, body: &str) -> Result<Response> {
        let limits: MachineLimits = serde_json::from_str(body)
            .map_err(|_| ApiError::invalid("Invalid CPU or memory limit."))?;
        let previous = self.configured_limits.get();
        self.apply_limits(Some(limits)).await?;
        let write = self.journal.put(LIMITS_KEY, &limits);
        let appended = write.is_ok();
        if let Err(error) = write.and_then(|()| self.journal.flush()) {
            if let Err(rollback) = self.apply_limits(previous).await {
                self.host.warn(&format!("Cannot restore resource limits: {rollback}"));
                return Err(ApiError::internal("Resource limits changed but could not be saved."));
            }
            // Even when flush fails, the last line can survive a reload.
            if appended {
                self.restore_saved_limits(previous)?;
            }
            return Err(error.into());
        }
        self.note_engine_change();
        Ok(Response::json(200, &limits))
    }

    fn restore_saved_limits(&self, previous: Option<MachineLimits>) -> Result<()> {
        let undo = match previous {
            Some(old) => self.journal.put(LIMITS_KEY, &old),
            None => self.journal.remove(LIMITS_KEY),
        };
        undo.and_then(|()| self.journal.flush()).map_err(|error| {
            self.host.warn(&format!("Cannot restore saved resource limits: {error}"));
            ApiError::internal("Resource limits may change after restart.")
        })
    }

    pub(crate) async fn apply_limits(&self, limits: Option<MachineLimits>) -> Result<()> {
        if let Some(MachineLimits { cpus, memory }) = limits {
            if !(1..=4).contains(&cpus) {
                return Err(ApiError::invalid("CPU limit must be between 1 and 4."));
            }
            if !(1024 * MIB..=4096 * MIB).contains(&memory) || !memory.is_multiple_of(MIB) {
                return Err(ApiError::invalid("Memory limit must be 1024–4096 whole MiB."));
            }
        }
        if !self.host.runtime().set_machine_limits(limits).await? {
            return Err(ApiError::conflict("Memory in use exceeds the requested limit."));
        }
        self.configured_limits.set(limits);
        Ok(())
    }

    pub(crate) async fn machine(&self, query: &Query) -> Result<Response> {
        let interval = query.number("interval")?.unwrap_or(USUAL_INTERVAL);
        if !INTERVALS.contains(&interval) {
            let (least, most) = (INTERVALS.start(), INTERVALS.end());
            let message = format!("The interval has to be from {least} to {most} milliseconds");
            return Err(ApiError::invalid(message));
        }
        let (first, next) = self.look(None).await?;
        if !query.flag("stream") {
            return Ok(Response::json(200, &first));
        }
        let first = stream::iter([Ok(json_line(&first))]);
        let rest = stream::unfold((self.clone(), next), move |(engine, next)| async move {
            engine.host.clock().sleep(Duration::from_millis(interval)).await;
            Some(match engine.look(Some(next)).await {
                Ok((line, next)) => (Ok(json_line(&line)), (engine, next)),
                Err(error) => (Err(error.message), (engine, next)),
            })
        });
        Ok(Response::stream(200, JSON, first.chain(rest).boxed_local()))
    }

    /// Changes the size of the disk, or saves again what the browser has deleted. The disk belongs to
    /// everybody, so also a project that may use everything cannot do this.
    pub(crate) async fn change_machine(&self, body: &str) -> Result<Response> {
        if self.asker().container.is_some() || self.asker().project.is_some() {
            return Err(ApiError::forbidden(
                "Only a person can change the disk, in the window of Cauldron",
            ));
        }
        let MachineChange { space, reset_disk_size, save_again } = serde_json::from_str(body)
            .map_err(|error| ApiError::invalid(format!("The body is not valid: {error}")))?;
        if reset_disk_size {
            if space.is_some() || save_again {
                return Err(ApiError::invalid("Disk reset requires a separate request."));
            }
            let space = self.host.runtime().set_disk_size(None).await?;
            if space.configured != Some(false) {
                return Err(ApiError::conflict("The disk limit could not be cleared."));
            }
            return Ok(Response::json(200, &space));
        }
        if save_again {
            let space = self.host.runtime().save_again().await?;
            // Images that no container has open are gone.
            if let Ok(images) = self.host.images().list().await {
                *self.images.borrow_mut() = images.into_iter().map(StoredImage::new).collect();
            }
            return Ok(Response::json(200, &space));
        }
        let Some(SpaceChange { size }) = space else {
            return Err(ApiError::invalid("The body has nothing to change"));
        };
        if size < LEAST_DISK {
            return Err(ApiError::invalid("The disk has to have at least 1 GB"));
        }
        let space = self.host.runtime().set_disk_size(Some(size)).await?;
        if space.size != size {
            let least = (space.used / 1e9 * 10.0).ceil() / 10.0;
            let message = format!(
                "Cauldron uses {least} GB, so its disk cannot be smaller than that. Free some space first"
            );
            return Err(ApiError::conflict(message));
        }
        Ok(Response::json(200, &space))
    }

    /// Whether programs cannot start because the browser gives this tab nothing more.
    pub(crate) async fn has_lost_room(&self) -> bool {
        let picture = self.host.runtime().live(None).await;
        picture.is_ok_and(|picture| picture.programs.is_some_and(|programs| programs.is_lost))
    }

    /// One line, and what to pass on for the next one.
    async fn look(&self, after: Option<u64>) -> Result<(Machine, u64)> {
        let picture = match self.host.runtime().live(after).await {
            // It cannot tell. A picture with nothing in it is better than none.
            Err(RuntimeError::Unsupported(_)) => {
                LivePicture { time: self.now().0 as f64 / 1e6, ..LivePicture::default() }
            }
            picture => picture?,
        };
        let containers = picture.containers.into_iter().map(|container| MachineContainer {
            id: container.id,
            cpu: container.cpu_time as f64 / 1e6,
            memory: container.memory,
            reserved: container.reserved,
            waits_for: container.waits_for,
        });
        let resources = self.resources();
        let line = Machine {
            time: picture.time,
            cpus: resources.cpus,
            memory: MachineMemory { used: picture.memory, total: resources.memory },
            space: picture.space,
            waits_for: picture.waits_for,
            programs: picture.programs,
            refusals: picture.refusals,
            pulls: self.pulls(),
            containers: containers.collect(),
            processes: picture.processes.into_iter().map(describe).collect(),
            connections: picture.connections,
            events: picture.events,
            missed: picture.missed,
        };
        Ok((line, picture.next))
    }
}

fn describe(LiveProcess { container, user, process }: LiveProcess) -> MachineProcess {
    MachineProcess {
        container,
        pid: process.pid,
        parent: process.parent,
        command: command_of(&process),
        name: process.name,
        user,
        state: match process.state.as_str() {
            "R" => ProcessState::Running,
            "T" | "t" => ProcessState::Stopped,
            "Z" | "X" => ProcessState::Zombie,
            _ => ProcessState::Sleeping,
        },
        threads: process.threads,
        started: process.started,
        cpu: process.cpu_time as f64 / 1e6,
        memory: process.memory,
        listening: process.listening,
    }
}
