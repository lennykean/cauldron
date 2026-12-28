//! What everything needs that happens to an environment.

use crate::api::Known;
use crate::owners::Owners;
use crate::rows::Rows;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use wci_api::Time;
use wci_api::environments::{Container, Need, NeedState};
use wci_api::projects::{Event, Reference, What};
use wci_compose::api::{Place, Places};
use wci_compose::docker::Result;
use wci_compose::files::Files;
use wci_compose::run::report::{Context, Listener};
use wci_core::{Keep, Trial};

/// An operation on an environment.
#[derive(Clone)]
pub struct Work {
    /// Of the environment.
    pub name: String,
    pub context: Context,
    pub known: Rc<Known>,
    pub keep: Rc<dyn Keep>,
    pub owners: Rc<dyn Owners>,
    /// The engine has begun it by itself, so it does not matter how long nobody is there.
    pub is_patient: bool,
    /// Until the hard part is done, if the engine has begun it.
    pub trial: Rc<RefCell<Option<Trial>>>,
    places: Rc<dyn Places>,
    started: Time,
    /// How long it has waited for somebody who had to do something, in milliseconds.
    waited: Rc<Cell<u64>>,
}

/// Somebody has to do something. It ends when this is dropped.
pub struct Pause {
    work: Work,
    since: Time,
}

impl Drop for Pause {
    fn drop(&mut self) {
        let time = self.work.context.docker.now().since(self.since).as_millis() as u64;
        self.work.waited.set(self.work.waited.get() + time);
    }
}

impl Work {
    pub fn new(
        name: String,
        context: Context,
        known: Rc<Known>,
        keep: Rc<dyn Keep>,
        owners: Rc<dyn Owners>,
        places: Rc<dyn Places>,
    ) -> Work {
        let started = context.docker.now();
        Work {
            name,
            context,
            known,
            keep,
            owners,
            is_patient: false,
            trial: Rc::default(),
            places,
            started,
            waited: Rc::default(),
        }
    }

    /// The files of a volume.
    pub async fn files(&self, volume: &str) -> Result<Rc<dyn Place>> {
        let volume = Some(volume.to_string());
        let reference = Reference { volume, folder: "/".into(), ..Reference::default() };
        self.places.place(&self.context.docker, &reference).await
    }

    /// Finds out what the project has of what it needs from people.
    pub async fn look_for(&self, needs: &mut [Need]) {
        self.owners.look_for(&self.name, needs).await;
        let skipped = self.known.records.get(&self.name).skipped;
        for need in needs.iter_mut().filter(|need| need.is_lacking()) {
            if skipped.contains(&need.name) {
                need.state = NeedState::Skipped;
            }
        }
    }

    /// The same work, with the files of the project for those who build images.
    pub fn with_files(&self, place: Option<Rc<dyn Place>>) -> Work {
        let files = place.map(|place| -> Rc<dyn Files> { place });
        Work { context: self.context.clone().with_files(files), ..self.clone() }
    }

    /// The containers, for everybody who reads along. A new list takes the place of the one that
    /// other operations have.
    pub fn rows(&self, new: Option<Vec<Container>>) -> Rc<Rows> {
        let rows = self.known.rows(&self.context.docker, &self.name);
        if let Some(new) = new {
            rows.set(new);
        }
        let context = self.context.clone();
        rows.listen(move |rows| context.tell(What::Containers { containers: rows.to_vec() }));
        rows
    }

    pub fn is_interrupted(&self) -> bool {
        self.context.interrupts.count() > 0
    }

    /// This goes on, but somebody else may change the environment now. If they do, it ends.
    pub fn give_turn(&self) {
        self.known.leave(&self.name, &self.context.interrupts);
        self.context.finish_changes();
    }

    pub fn pause(&self) -> Pause {
        Pause { work: self.clone(), since: self.context.docker.now() }
    }

    /// How long everything has taken until now, in milliseconds.
    pub fn took(&self) -> u64 {
        let time = self.context.docker.now().since(self.started).as_millis() as u64;
        time.saturating_sub(self.waited.get())
    }

    /// The same work, but `hear` gets everything as well that others hear.
    pub fn heard_by(&self, hear: impl Fn(&Event) + 'static) -> Context {
        self.context.told_to(Rc::new(Ears { context: self.context.clone(), hear: Box::new(hear) }))
    }
}

struct Ears {
    context: Context,
    hear: Box<dyn Fn(&Event)>,
}

impl Listener for Ears {
    fn tell(&self, event: Event) {
        (self.hear)(&event);
        self.context.tell(event.what);
    }

    fn ask(
        &self,
        _time: Time,
        text: String,
        default: bool,
    ) -> futures::future::LocalBoxFuture<'static, bool> {
        let context = self.context.clone();
        Box::pin(async move { context.ask(text, default).await })
    }

    fn show_output(&self, source: wci_compose::run::follow::Source, since: Option<Time>) {
        self.context.show_output(source, since);
    }

    fn finish_changes(&self) {
        self.context.finish_changes();
    }
}
