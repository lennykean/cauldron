//! Other parts of wci that answer requests of their own, such as Compose. They depend on the engine,
//! and the engine only knows that they are there.

use crate::api::{Request, Response};
use crate::{Engine, Host};
use futures::future::LocalBoxFuture;
use std::rc::Rc;

/// Answers all requests below `/cauldron/v1/NAME`, where the name is the one in
/// [`Engine::extend`]. For errors, there is `ApiError`, which becomes a response.
///
/// Everything that the engine can do is open to an extension with [`Engine::call`] for JSON, and with
/// [`Engine::request`] for answers that go on. Both skip HTTP, but not the checks.
pub trait Extension<H: Host> {
    /// The path still has everything, for example `/cauldron/v1/projects/up?name=web`. As for the
    /// engine's own requests, dropping the future or the body means that the client has left. What
    /// has to go on regardless belongs in [`Engine::spawn`].
    fn request(
        self: Rc<Self>,
        engine: Engine<H>,
        request: Request,
    ) -> LocalBoxFuture<'static, Response>;

    /// Whether programs in a project can send a request. `parts` are those of the path after the
    /// name. Before this becomes true, every answer must only be about what [`Engine::sees`] knows for
    /// whoever asks. What goes through [`Engine::request`] is.
    fn is_for_projects(&self, _method: &str, _parts: &[&str]) -> bool {
        false
    }

    /// Whether a request that is no `GET` only reads something. All others need a permission, if a
    /// project has to ask before it uses Docker.
    fn changes_nothing(&self, _method: &str, _parts: &[&str]) -> bool {
        false
    }

    /// What this part is doing for somebody right now, in short words (for example
    /// `"shop is being made"`). `None` if nothing runs that a reload would end.
    fn doing(&self) -> Option<String> {
        None
    }
}

impl<H: Host> Engine<H> {
    /// What the engine runs on. An extension shares its clock and its random numbers.
    pub fn host(&self) -> &H {
        &self.host
    }

    /// Adds a part that answers all requests below `/cauldron/v1/NAME`.
    pub fn extend(&self, name: &'static str, extension: Rc<dyn Extension<H>>) {
        self.extensions.borrow_mut().insert(name, extension);
    }
}
