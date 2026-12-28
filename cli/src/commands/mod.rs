//! What the commands do. Which commands there are, and what they take, is in the text files here.

pub mod bridge;
pub mod containers;
pub mod contexts;
pub mod copy;
pub mod images;
pub mod live;
pub mod logins;
pub mod moments;
pub mod networks;
pub mod projects;
pub mod prune;
pub mod registry;
pub mod run;
pub mod stats;
pub mod system;
pub mod volumes;

use crate::build;
use crate::cli::Cli;
use crate::failure::Result;
use crate::flags::Flags;
use crate::inspect;

pub type Action = fn(&Cli, &Flags) -> Result;

/// The function behind a command. `name` is the first one of its names.
pub fn action(name: &str) -> Option<Action> {
    Some(match name {
        "buildx build" => build::build,
        "buildx du" => build::du,
        "buildx prune" => build::prune,
        "buildx version" => build::version,
        "container attach" => run::attach,
        "container commit" => containers::commit,
        "container cp" => copy::cp,
        "container create" => run::create,
        "container diff" => containers::diff,
        "container exec" => run::exec,
        "container export" => containers::export,
        "container inspect" => inspect::containers,
        "container kill" => containers::kill,
        "container logs" => containers::logs,
        "container ls" => containers::ps,
        "container pause" => containers::pause,
        "container port" => containers::port,
        "container prune" => containers::prune,
        "container rename" => containers::rename,
        "container restart" => containers::restart,
        "container rm" => containers::rm,
        "container run" => run::run,
        "container start" => run::start_containers,
        "container stats" => stats::stats,
        "container stop" => containers::stop,
        "container top" => containers::top,
        "container unpause" => containers::unpause,
        "container update" => containers::update,
        "container wait" => containers::wait,
        "context inspect" => contexts::inspect,
        "context ls" => contexts::ls,
        "context show" => contexts::show,
        "image history" => images::history,
        "image import" => images::import,
        "image inspect" => images::inspect,
        "image load" => images::load,
        "image ls" => images::ls,
        "image prune" => images::prune,
        "image pull" => images::pull,
        "image push" => images::push,
        "image rm" => images::rm,
        "image save" => images::save,
        "image tag" => images::tag,
        "network connect" => networks::connect,
        "network create" => networks::create,
        "network disconnect" => networks::disconnect,
        "network inspect" => networks::inspect,
        "network ls" => networks::ls,
        "network prune" => networks::prune,
        "network rm" => networks::rm,
        "volume create" => volumes::create,
        "volume inspect" => volumes::inspect,
        "volume ls" => volumes::ls,
        "volume prune" => volumes::prune,
        "volume rm" => volumes::rm,
        "system df" => system::df,
        "system events" => system::events,
        "system info" => system::info,
        "system prune" => system::prune,
        "inspect" => inspect::any,
        "login" => registry::login,
        "logout" => registry::logout,
        "search" => registry::search,
        "version" => system::version,
        "bridge-off" => bridge::off,
        "bridge-on" => bridge::on,
        "bridge-status" => bridge::status,
        "live-view" => live::live_view,
        "login-ls" => logins::ls,
        "moment-export" => moments::export,
        "moment-import" => moments::import,
        "moment-inspect" => moments::inspect,
        "moment-ls" => moments::ls,
        "moment-rename" => moments::rename,
        "moment-restore" => moments::restore,
        "moment-rm" => moments::rm,
        "moment-save" => moments::save,
        "moment-settings" => moments::settings,
        "open" => projects::open,
        "project-ls" => projects::ls,
        "project-rebuild" => projects::rebuild,
        "project-rm" => projects::rm,
        "project-start" => projects::start,
        "project-stop" => projects::stop,
        _ => return None,
    })
}

/// Why there is no such command, for those that Docker has.
pub fn missing(name: &str) -> Option<&'static str> {
    if let Some(name) = name.strip_prefix("buildx ").or(name.strip_prefix("builder ")) {
        return Some(match name {
            "bake" => {
                "it builds one image at a time. For several that belong together, use compose build"
            }
            "create" | "inspect" | "ls" | "rm" | "stop" | "use" | "dial-stdio" | "install"
            | "uninstall" => "it has one builder, which is always ready",
            "dap" | "history" | "imagetools" | "policy" => "its builder only makes images",
            _ => return None,
        });
    }
    Some(match name {
        "swarm" | "node" | "service" | "stack" | "secret" | "config" | "volume update" => {
            "it runs containers on one machine and not in a swarm. For several containers that belong together, use compose"
        }
        "context create" | "context export" | "context import" | "context rm"
        | "context update" | "context use" => {
            "it has only the default context. For another engine, use --host or DOCKER_HOST"
        }
        "plugin" => "volumes, networks and logs work without plugins",
        "checkpoint" => "moment-save saves the whole machine, with everything that runs",
        "manifest" | "trust" => "it takes images as registries have them",
        "bake" => return missing("buildx bake"),
        "compose bridge" => "it makes files for Kubernetes, and this runs projects itself",
        "compose publish" => "projects are in files, and not in registries",
        "compose alpha" => "it is for experiments of Docker",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use crate::spec;

    #[test]
    fn every_command_does_something() {
        for command in spec::all().iter().filter(|command| !command.group) {
            let name = command.names[0];
            // Those of Compose have a test of their own.
            assert!(name.starts_with("compose ") || super::action(name).is_some(), "{name}");
        }
    }
}
