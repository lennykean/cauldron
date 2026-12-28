//! The program has two names. Under the name `docker`, everything that it says about itself is
//! what Docker's client says, so that scripts find what they look for.

use std::sync::OnceLock;

pub const PRODUCT: &str = "Cauldron";

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// The version of Docker's client that this program is compatible with, and tested against.
pub const DOCKER_VERSION: &str = "29.5.0";

/// The same for Docker Compose.
pub const COMPOSE_VERSION: &str = "5.8.1";

static PROGRAM: OnceLock<&str> = OnceLock::new();

/// `docker` if the program was called by that name, otherwise `cauldron`.
pub fn program() -> &'static str {
    PROGRAM.get().unwrap_or(&"cauldron")
}

/// From the first word of the command line. Returns whether it is an old name of `docker compose`.
pub fn set_program(called: &str) -> bool {
    let name = called.rsplit('/').next().unwrap_or(called);
    let _ = PROGRAM.set(if name.starts_with("docker") { "docker" } else { "cauldron" });
    name == "docker-compose"
}
