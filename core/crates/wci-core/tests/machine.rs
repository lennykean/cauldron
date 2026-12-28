//! Global CPU, memory and disk limits.

mod common;

use common::World;
use serde_json::{Value, json};
use wci_api::machine::{MachineLimits, MachineSpace};
use wci_stand_ins::Simulation;

const PATH: &str = "/cauldron/v1/machine";
const GB: f64 = 1e9;

fn resize(size: f64) -> Value {
    json!({ "space": { "size": size } })
}

#[test]
fn a_person_can_change_the_size_of_the_disk() {
    let world = World::new();
    // A machine that has no disk.
    assert_eq!(world.get(PATH)["space"], Value::Null);
    world.fails(501, "POST", PATH, resize(80.0 * GB));

    let (size, used) = (60.0 * GB, 12.34 * GB);
    let usual = Some(50.0 * GB);
    let space = MachineSpace {
        size,
        used,
        free: size - used,
        most: Some(90.0 * GB),
        raised_from: usual,
        ..MachineSpace::default()
    };
    world.simulation.runtime().set_space(space);
    assert_eq!(world.get(PATH)["space"]["raisedFrom"], 50.0 * GB);

    let (status, answer) = world.call("POST", PATH, resize(20.0 * GB));
    assert_eq!((status, &answer["size"]), (200, &json!(20.0 * GB)), "{answer}");
    assert_eq!(world.get(PATH)["space"], answer);
    assert_eq!(answer["configured"], true);
    assert_eq!(answer["raisedFrom"], Value::Null, "somebody has chosen this one");

    let message = world.fails(409, "POST", PATH, resize(12.0 * GB));
    assert_eq!(
        message,
        "Cauldron uses 12.4 GB, so its disk cannot be smaller than that. Free some space first"
    );
    assert_eq!(world.get(PATH)["space"], answer, "nothing has changed");

    world.fails(400, "POST", PATH, resize(0.5 * GB));
    world.fails(400, "POST", PATH, resize(-1.0));
    world.fails(400, "POST", PATH, json!({ "space": { "sise": GB } }));
    world.fails(400, "POST", PATH, json!({ "space": { "size": null } }));
    world.fails(400, "POST", PATH, json!({ "resetDiskSize": true, "space": { "size": GB } }));
    world.fails(400, "POST", PATH, json!({ "resetDiskSize": true, "saveAgain": true }));
    assert_eq!(world.get(PATH)["space"], answer);

    let (status, cleared) = world.call("POST", PATH, json!({ "resetDiskSize": true }));
    assert_eq!(status, 200);
    assert_eq!(cleared["configured"], false);
    assert_eq!(cleared["size"], 90.0 * GB);
    assert_eq!(cleared["used"], used);
    assert_eq!(world.get(PATH)["space"], cleared);
}

#[test]
fn applying_the_initial_cpu_and_memory_values_enables_limits_across_restarts() {
    let path = "/cauldron/v1/machine/limits";
    let simulation = Simulation::new();
    let defaults = MachineLimits { cpus: 4, memory: 4 << 30 };
    simulation.runtime().set_default_limits(defaults);
    let world = World::in_simulation(simulation);
    let pair = json!(defaults);
    let mut expected = pair.clone();
    expected["configured"] = json!(false);
    assert_eq!(world.get(path), expected);
    world.fails(400, "POST", path, json!({ "cpus": 1, "memory": 0 }));
    assert_eq!(world.get(path), expected);
    world.simulation.storage.set_full(true);
    world.fails(500, "POST", path, json!({ "cpus": 2, "memory": 2_u64 << 30 }));
    assert_eq!(world.get(path), expected, "the failed write left the machine unconfigured");
    world.simulation.storage.set_full(false);
    assert_eq!(world.call("POST", path, pair.clone()), (200, pair));
    expected["configured"] = json!(true);
    assert_eq!(world.get(path), expected);
    assert_eq!(world.restart().get(path), expected);
}

#[test]
fn stats_only_clamp_container_memory_to_a_configured_budget() {
    const GIB: u64 = 1 << 30;
    let path = "/cauldron/v1/machine/limits";
    let simulation = Simulation::new();
    let defaults = MachineLimits { cpus: 4, memory: 4 * GIB };
    simulation.runtime().set_default_limits(defaults);
    let world = World::in_simulation(simulation);
    world.run("large", "sleep 1000", json!({ "HostConfig": { "Memory": 6 * GIB } }));
    world.run("small", "sleep 1000", json!({ "HostConfig": { "Memory": GIB } }));
    world.run("plain", "sleep 1000", json!({}));
    let limit = |name: &str| {
        let stats = world.get(&format!("/containers/{name}/stats?stream=0&one-shot=1"));
        stats["memory_stats"]["limit"].as_u64().unwrap()
    };

    assert_eq!(limit("large"), 6 * GIB);
    assert_eq!(limit("plain"), defaults.memory);
    let budget = json!({ "cpus": 2, "memory": 2 * GIB });
    assert_eq!(world.call("POST", path, budget).0, 200);
    assert_eq!(limit("large"), 2 * GIB);
    assert_eq!(limit("small"), GIB);
    assert_eq!(limit("plain"), 2 * GIB);
    assert_eq!(world.call("DELETE", path, Value::Null).0, 200);
    assert_eq!(limit("large"), 6 * GIB);
    assert_eq!(limit("plain"), defaults.memory);
    assert_eq!(world.call("POST", path, json!(defaults)).0, 200);
    assert_eq!(limit("large"), defaults.memory);
}

#[test]
fn removing_a_budget_clears_the_running_machine_and_the_saved_limits() {
    let path = "/cauldron/v1/machine/limits";
    let simulation = Simulation::new();
    simulation.runtime().set_default_limits(MachineLimits { cpus: 4, memory: 4 << 30 });
    let world = World::in_simulation(simulation);
    let initial = world.get(path);
    assert_eq!(initial["configured"], false);

    let budget = json!({ "cpus": 1, "memory": 2_u64 << 30 });
    assert_eq!(world.call("POST", path, budget.clone()), (200, budget));
    let world = world.restart();
    let configured = world.get(path);
    assert_eq!(configured, json!({ "cpus": 1, "memory": 2_u64 << 30, "configured": true }));

    world.simulation.storage.set_full(true);
    world.fails(500, "DELETE", path, Value::Null);
    assert_eq!(world.get(path), configured);
    world.simulation.storage.set_full(false);
    let world = world.restart();
    assert_eq!(world.get(path), configured);

    // The delete was appended, even though flush could not confirm it.
    world.simulation.storage.fail_next_flush();
    world.fails(500, "DELETE", path, Value::Null);
    assert_eq!(world.get(path), configured);
    let world = world.restart();
    assert_eq!(world.get(path), configured);

    // If the runtime refuses the change, restore the journal before returning.
    world.simulation.runtime().be_minimal();
    world.fails(501, "DELETE", path, Value::Null);
    let world = world.restart();
    assert_eq!(world.get(path), configured);

    assert_eq!(world.call("DELETE", path, Value::Null), (200, initial.clone()));
    assert_eq!(world.get(path), initial);
    let machine = world.get(PATH);
    assert_eq!(machine["cpus"], initial["cpus"]);
    assert_eq!(machine["memory"]["total"], initial["memory"]);
    let world = world.restart();
    assert_eq!(world.get(path), initial);
    assert_eq!(world.call("DELETE", path, Value::Null), (200, initial));
}

#[test]
fn containers_cannot_remove_the_budget_even_when_it_matches_the_initial_values() {
    let path = "/cauldron/v1/machine/limits";
    let simulation = Simulation::new();
    let defaults = MachineLimits { cpus: 4, memory: 4 << 30 };
    simulation.runtime().set_default_limits(defaults);
    let mut world = World::in_simulation(simulation);
    let id = world.create("worker", "true", json!({}));
    assert_eq!(world.call("POST", path, json!(defaults)).0, 200);
    let container = world.engine.for_container(&id).unwrap();
    world.act_as(container, |world| world.fails(403, "DELETE", path, Value::Null));
    assert_eq!(world.get(path)["configured"], true);

    assert_eq!(world.call("DELETE", path, Value::Null).0, 200);
    assert_eq!(world.restart().get(path)["configured"], false);
}
