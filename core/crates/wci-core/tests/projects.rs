//! What programs reach that ask from inside of a project.

mod common;

use common::{IMAGE, World};
use futures::StreamExt;
use futures::channel::mpsc;
use serde_json::{Value, json};
use std::cell::RefCell;
use std::rc::Rc;
use wci_core::Project;
use wci_core::host::{Client, Connection, ProgramId, To};

/// A program that has connected to the socket in its container, and sends one request after the other.
struct Socket {
    input: mpsc::UnboundedSender<Vec<u8>>,
    output: Rc<RefCell<Vec<u8>>>,
}

impl Socket {
    fn open(world: &World, container: &str) -> Self {
        Socket::connect(world, container, false)
    }

    /// The machine itself asks, for a program in this container.
    fn machine(world: &World, container: &str) -> Self {
        Socket::connect(world, container, true)
    }

    fn connect(world: &World, container: &str, signs_in: bool) -> Self {
        let container = world.inspect(container)["Id"].as_str().unwrap().to_owned();
        let (input, from_program) = mpsc::unbounded();
        let (sender, mut to_program) = mpsc::channel(0);
        let connection = Connection { input: from_program.map(Ok).boxed_local(), output: sender };
        let program = ProgramId { pid: 7, uid: 1000, gid: 1000 };
        let to = if signs_in { To::SignIn } else { To::Api };
        world.simulation.runtime().connect(Client { container, program, connection, to });
        let output = Rc::new(RefCell::new(Vec::new()));
        let bytes = output.clone();
        world.engine.spawn(async move {
            while let Some(piece) = to_program.next().await {
                bytes.borrow_mut().extend(piece);
            }
        });
        Socket { input, output }
    }

    /// Sends a request that has to fail, and returns the message.
    fn fails(&self, world: &World, status: u16, method: &str, path: &str, body: Value) -> String {
        let (actual, answer) = self.call(world, method, path, body);
        assert_eq!(actual, status, "{method} {path}: {answer}");
        answer["message"].as_str().unwrap_or_else(|| panic!("no message in {answer}")).into()
    }

    fn get(&self, world: &World, path: &str) -> Value {
        let (status, answer) = self.call(world, "GET", path, Value::Null);
        assert_eq!(status, 200, "GET {path}: {answer}");
        answer
    }

    fn call(&self, world: &World, method: &str, path: &str, body: Value) -> (u16, Value) {
        let body = if body.is_null() { String::new() } else { body.to_string() };
        let length = body.len();
        let request = format!("{method} {path} HTTP/1.1\r\nContent-Length: {length}\r\n\r\n{body}");
        self.input.unbounded_send(request.into_bytes()).unwrap();
        world.pass(0.1);
        let answer = String::from_utf8(self.output.take()).unwrap();
        let (head, body) = answer.split_once("\r\n\r\n").expect("there is an answer");
        let status = head.split(' ').nth(1).unwrap().parse().unwrap();
        (status, serde_json::from_str(body).unwrap_or(Value::String(body.into())))
    }
}

fn not_for_shop(action: &str) -> String {
    format!(
        "cannot {action}: it belongs to Cauldron and not to shop. To allow more, click shop at the top left, then Access."
    )
}

/// Everything that `work` does happens for a project.
fn inside<T>(world: &mut World, project: &Rc<Project>, work: impl FnOnce(&World) -> T) -> T {
    let engine = world.engine.for_project(project);
    let person = std::mem::replace(&mut world.engine, engine);
    let result = work(world);
    world.engine = person;
    result
}

/// Makes a project with a container that has the socket.
fn make(world: &mut World, name: &str) -> Rc<Project> {
    let project = world.engine.create_project(name).unwrap();
    let socket = "/var/run/docker.sock:/var/run/docker.sock";
    let options = json!({ "HostConfig": { "Binds": [socket] } });
    inside(world, &project, |world| world.run(&format!("{name}-dev"), "sleep 1000", options));
    project
}

#[test]
fn what_is_made_in_a_project_belongs_to_it() {
    let mut world = World::new();
    make(&mut world, "shop");
    let socket = Socket::open(&world, "shop-dev");
    let labels = json!({ "cauldron.project": "blog", "a": "b" });
    let expected = json!({ "cauldron.project": "shop", "a": "b" });

    let options =
        json!({ "Image": IMAGE, "Labels": labels, "HostConfig": { "Binds": ["data:/data"] } });
    let (status, answer) = socket.call(&world, "POST", "/containers/create?name=web", options);
    assert_eq!(status, 201, "{answer}");
    assert_eq!(world.inspect("web")["Config"]["Labels"], expected);
    let (status, answer) =
        socket.call(&world, "POST", "/volumes/create", json!({ "Name": "more", "Labels": labels }));
    assert_eq!((status, &answer["Labels"]), (201, &expected));
    let (status, _) =
        socket.call(&world, "POST", "/networks/create", json!({ "Name": "net", "Labels": labels }));
    assert_eq!((status, &world.get("/networks/net")["Labels"]), (201, &expected));

    let filter = "filters=%7B%22label%22%3A%5B%22cauldron.project%3Dshop%22%5D%7D";
    let list = world.get(&format!("/containers/json?all=1&{filter}"));
    let names: Vec<_> = list.as_array().unwrap().iter().map(|it| &it["Names"][0]).collect();
    assert_eq!(names, ["/web", "/shop-dev"]);
    let volumes = world.get(&format!("/volumes?{filter}"));
    assert_eq!(volumes["Volumes"].as_array().unwrap().len(), 2, "{volumes}");

    // Outside of a project, the label means nothing.
    world.create("other", "", json!({ "Labels": labels }));
    assert_eq!(world.inspect("other")["Config"]["Labels"], json!({ "a": "b" }));

    let world = world.restart();
    assert_eq!(world.engine.projects()[0].name(), "shop");
    assert_eq!(world.inspect("web")["Config"]["Labels"], expected);
}

#[test]
fn a_name_that_comes_back_inherits_nothing() {
    let mut world = World::new();
    let first = make(&mut world, "shop");
    assert_eq!(world.engine.create_project("shop").err().unwrap().status, 409);
    assert_eq!(world.engine.create_project("../shop").err().unwrap().status, 400);
    let message = world.engine.remove_project(&first.id).unwrap_err().message;
    assert_eq!(message, "The environment still has the container shop-dev");
    inside(&mut world, &first, |world| {
        world.call("POST", "/volumes/create", json!({ "Name": "data" }));
    });
    assert_eq!(world.get("/volumes/data")["Labels"], json!({ "cauldron.project": "shop" }));

    world.remove("shop-dev");
    world.engine.remove_project(&first.id).unwrap();
    assert_eq!(world.get("/volumes/data")["Labels"], Value::Null, "nobody has it any more");
    let second = world.engine.create_project("shop").unwrap();
    assert_ne!(first.id, second.id);
    assert_eq!(world.get("/volumes/data")["Labels"], Value::Null);
}

/// `shop` with a socket, and other things that it should never notice.
struct Neighbours {
    world: World,
    shop: Rc<Project>,
    blog: Rc<Project>,
    socket: Socket,
    /// Of `blog-db`.
    id: String,
}

fn neighbours() -> Neighbours {
    let mut world = World::new();
    let blog = make(&mut world, "blog");
    let id = inside(&mut world, &blog, |world| {
        world.call("POST", "/networks/create", json!({ "Name": "blog-net" }));
        let host = json!({ "Binds": ["blog-data:/data"], "NetworkMode": "blog-net" });
        world.run("blog-db", "sleep 1000", json!({ "HostConfig": host }))
    });
    let host = json!({ "Binds": ["mine-data:/data"] });
    world.run("mine", "sleep 1000", json!({ "HostConfig": host }));
    world.call("POST", "/networks/create", json!({ "Name": "mine-net" }));
    let shop = make(&mut world, "shop");
    let socket = Socket::open(&world, "shop-dev");
    Neighbours { world, shop, blog, socket, id }
}

#[test]
fn containers_of_others_do_not_exist() {
    let Neighbours { world, socket, id, .. } = neighbours();
    let names = |list: Value| -> Vec<String> {
        let names = list.as_array().unwrap().iter().map(|it| it["Names"][0].to_string());
        names.collect()
    };
    assert_eq!(names(socket.get(&world, "/containers/json?all=1")), ["\"/shop-dev\""]);
    let filter = format!("filters=%7B%22id%22%3A%5B%22{id}%22%5D%7D");
    assert_eq!(socket.get(&world, &format!("/containers/json?all=1&{filter}")), json!([]));
    assert_eq!(socket.get(&world, "/info")["Containers"], 1);

    let requests = [
        ("GET", "json"),
        ("GET", "logs?stdout=1"),
        ("GET", "top"),
        ("GET", "stats?stream=0"),
        ("GET", "changes"),
        ("GET", "export"),
        ("GET", "archive?path=/etc"),
        ("PUT", "archive?path=/etc"),
        ("POST", "start"),
        ("POST", "stop"),
        ("POST", "restart"),
        ("POST", "kill"),
        ("POST", "pause"),
        ("POST", "unpause"),
        ("POST", "wait"),
        ("POST", "rename?name=other"),
        ("POST", "resize?h=1&w=1"),
        ("POST", "attach?stdout=1"),
    ];
    for name in ["blog-db", "/blog-db", &id, &id[..12], &id[..5], "mine"] {
        let path = name.replace('/', "%2F");
        let expected = format!("No such container: {name}");
        for (method, action) in requests {
            let path = format!("/containers/{path}/{action}");
            assert_eq!(socket.fails(&world, 404, method, &path, Value::Null), expected, "{path}");
        }
        for action in ["update", "exec"] {
            let (path, body) = (format!("/containers/{path}/{action}"), json!({ "Cmd": ["id"] }));
            let body = if action == "exec" { body } else { json!({ "Memory": 1 }) };
            assert_eq!(socket.fails(&world, 404, "POST", &path, body), expected);
        }
        let commit = format!("/commit?container={path}");
        assert_eq!(socket.fails(&world, 404, "POST", &commit, json!({})), expected);
        let remove = format!("/containers/{path}?force=1");
        assert_eq!(socket.fails(&world, 404, "DELETE", &remove, Value::Null), expected);
        let files = format!("/cauldron/v1/files?container={path}&path=/etc");
        assert_eq!(socket.fails(&world, 404, "GET", &files, Value::Null), expected);
        // Neither what they have can be copied from there, nor anything to there.
        for copy in [
            format!("container={path}&path=/etc&toContainer=shop-dev&to=/x"),
            format!("container=shop-dev&path=/etc&toContainer={path}&to=/x"),
        ] {
            let copy = format!("/cauldron/v1/files/copy?{copy}");
            assert_eq!(socket.fails(&world, 404, "POST", &copy, Value::Null), expected);
        }
    }
    for copy in [
        "host=1&path=/root&toContainer=shop-dev&to=/x",
        "container=shop-dev&path=/etc&toHost=1&to=/x",
    ] {
        let copy = format!("/cauldron/v1/files/copy?{copy}");
        let message = socket.fails(&world, 403, "POST", &copy, Value::Null);
        assert!(message.contains("cannot use the files of the host"), "{message}");
    }
    socket.call(&world, "POST", "/containers/prune", Value::Null);
    assert_eq!(world.names(), ["blog-db", "blog-dev", "mine", "shop-dev"]);
    assert_eq!(world.state("blog-db"), "running 0");
}

#[test]
fn commands_in_containers_of_others_do_not_exist() {
    let Neighbours { world, socket, .. } = neighbours();
    let command = json!({ "Cmd": ["sh", "-c", "echo secret"], "AttachStdout": true });
    let (_, answer) = world.call("POST", "/containers/blog-db/exec", command);
    let id = answer["Id"].as_str().unwrap();
    let expected = format!("No such exec instance: {id}");
    for (method, action) in [("GET", "json"), ("POST", "start"), ("POST", "resize?h=1&w=1")] {
        let path = format!("/exec/{id}/{action}");
        let body = if action == "start" { json!({}) } else { Value::Null };
        assert_eq!(socket.fails(&world, 404, method, &path, body), expected);
    }
}

#[test]
fn volumes_and_networks_of_others_do_not_exist() {
    let Neighbours { world, socket, .. } = neighbours();
    assert_eq!(socket.get(&world, "/volumes")["Volumes"], json!([]));
    let networks = socket.get(&world, "/networks");
    let names = networks.as_array().unwrap().iter().map(|it| it["Name"].as_str().unwrap());
    let mut names: Vec<_> = names.collect();
    names.sort_unstable();
    assert_eq!(names, ["bridge", "none"], "every engine has these");
    let bridge = socket.get(&world, "/networks/bridge");
    let connected = bridge["Containers"].as_object().unwrap().values();
    assert_eq!(connected.map(|it| &it["Name"]).collect::<Vec<_>>(), ["shop-dev"]);
    let usage = socket.get(&world, "/system/df");
    assert_eq!(usage["ContainerUsage"]["TotalCount"], 1, "{usage}");
    assert_eq!(usage["VolumeUsage"]["TotalCount"], 0, "{usage}");

    for name in ["blog-data", "mine-data"] {
        let path = format!("/volumes/{name}");
        let expected = format!("get {name}: no such volume");
        for method in ["GET", "DELETE"] {
            assert_eq!(socket.fails(&world, 404, method, &path, Value::Null), expected);
        }
        let files = format!("/cauldron/v1/files?volume={name}&path=/");
        assert_eq!(socket.fails(&world, 404, "GET", &files, Value::Null), expected);
    }
    let id = world.get("/networks/blog-net")["Id"].as_str().unwrap().to_owned();
    for name in ["blog-net", "mine-net", &id, &id[..12]] {
        let path = format!("/networks/{name}");
        let expected = format!("network {name} not found");
        for method in ["GET", "DELETE"] {
            assert_eq!(socket.fails(&world, 404, method, &path, Value::Null), expected);
        }
        for action in ["connect", "disconnect"] {
            let (path, body) = (format!("{path}/{action}"), json!({ "Container": "shop-dev" }));
            assert_eq!(socket.fails(&world, 404, "POST", &path, body), expected);
        }
    }
    for kind in ["networks", "volumes"] {
        let path = format!("/{kind}/prune?filters=%7B%22all%22%3A%5B%22true%22%5D%7D");
        socket.call(&world, "POST", &path, Value::Null);
    }
    world.get("/networks/mine-net");
    world.remove("blog-db");
    world.get("/volumes/blog-data");
    socket.call(&world, "POST", "/volumes/prune", Value::Null);
    world.get("/volumes/blog-data");
}

#[test]
fn nothing_of_others_gets_into_a_new_container() {
    let Neighbours { world, socket, id, .. } = neighbours();
    let create = |status: u16, options: Value| {
        let mut body = json!({ "Image": IMAGE });
        body.as_object_mut().unwrap().extend(options.as_object().unwrap().clone());
        socket.fails(&world, status, "POST", "/containers/create", body)
    };
    let host = |host: Value| json!({ "HostConfig": host });
    let taken =
        "The volume name \"blog-data\" is already in use by another environment. Choose another one.";
    let mount = json!({ "Type": "volume", "Source": "blog-data", "Target": "/x" });
    assert_eq!(create(409, host(json!({ "Binds": ["blog-data:/x"] }))), taken);
    assert_eq!(create(409, host(json!({ "Mounts": [mount] }))), taken);

    let path = "/var/lib/docker/volumes/blog-data/_data";
    let mount = json!({ "Type": "bind", "Source": path, "Target": "/x" });
    for options in [json!({ "Binds": [format!("{path}:/x")] }), json!({ "Mounts": [mount] })] {
        let message = create(400, host(options));
        assert!(message.contains("does not exist"), "{message}");
    }
    for name in ["blog-db", "mine"] {
        let expected = format!("No such container: {name}");
        assert_eq!(create(400, host(json!({ "VolumesFrom": [name] }))), expected);
        for field in ["NetworkMode", "PidMode", "IpcMode"] {
            create(400, host(json!({ field: format!("container:{name}") })));
        }
    }
    // Whoever shares a network has the same localhost, where nothing asks for a password.
    for name in ["blog-db", "mine", &id] {
        assert_eq!(
            create(400, host(json!({ "NetworkMode": format!("container:{name}") }))),
            format!("joining network namespace of container: No such container: {name}")
        );
    }
    assert_eq!(
        create(404, host(json!({ "NetworkMode": "blog-net" }))),
        "network blog-net not found"
    );
    let networks = json!({ "NetworkingConfig": { "EndpointsConfig": { "blog-net": {} } } });
    assert_eq!(create(404, networks), "network blog-net not found");
    for options in [
        json!({ "Privileged": true }),
        json!({ "PidMode": "host" }),
        json!({ "NetworkMode": "host" }),
        json!({ "IpcMode": "host" }),
        json!({ "Devices": [{ "PathOnHost": "/dev/sda", "PathInContainer": "/dev/sda" }] }),
        json!({ "Binds": ["/proc:/x"] }),
    ] {
        create(400, host(options));
    }
    for (source, mode) in [("/", ""), ("/root/.aws", ""), ("/root/.config/git", ":ro")] {
        let message = create(403, host(json!({ "Binds": [format!("{source}:/x{mode}")] })));
        assert_eq!(message, not_for_shop(&format!("mount {source}")));
    }
    for (method, action) in [("GET", ""), ("GET", "/content"), ("POST", "/content")] {
        let path = format!("/cauldron/v1/files{action}?host=1&path=/root/.config/git/config");
        let message = socket.fails(&world, 403, method, &path, Value::Null);
        assert_eq!(message, not_for_shop("use the files of the host"));
    }
    assert_eq!(world.names(), ["blog-db", "blog-dev", "mine", "shop-dev"]);
    assert_eq!(world.get("/volumes")["Volumes"].as_array().unwrap().len(), 2, "none is left over");
}

#[test]
fn a_name_that_others_have_is_taken() {
    let Neighbours { world, socket, .. } = neighbours();
    let path = "/containers/create?name=blog-db";
    let message = socket.fails(&world, 409, "POST", path, json!({ "Image": IMAGE }));
    let expected = "Conflict. The container name \"/blog-db\" is already in use by another environment. You have to remove (or rename) that container to be able to reuse that name.";
    assert_eq!(message, expected);
    for (kind, name) in [("volume", "mine-data"), ("network", "blog-net")] {
        let path = format!("/{kind}s/create");
        let message = socket.fails(&world, 409, "POST", &path, json!({ "Name": name }));
        let expected = format!(
            "The {kind} name \"{name}\" is already in use by another environment. Choose another one."
        );
        assert_eq!(message, expected);
    }
}

#[test]
fn nobody_hears_what_others_do() {
    let Neighbours { mut world, shop, .. } = neighbours();
    let [all, own] = [None, Some(&shop)].map(|project| {
        let listen = |world: &World| world.listen(json!({}));
        match project {
            None => listen(&world),
            Some(project) => inside(&mut world, project, listen),
        }
    });
    world.call("POST", "/volumes/create", json!({ "Name": "more" }));
    world.run("mine-too", "exit 0", json!({}));
    world.pass(1.0);
    let heard = all.take();
    assert!(heard.iter().any(|event| event.contains("start")), "{heard:?}");
    assert_eq!(own.take(), Vec::<String>::new());

    inside(&mut world, &shop, |world| world.run("shop-web", "sleep 1000", json!({})));
    world.pass(1.0);
    let heard = own.take();
    assert!(heard.iter().any(|event| event.contains("start")), "{heard:?}");
}

#[test]
fn what_a_project_makes_has_the_same_limits() {
    let Neighbours { world, socket, .. } = neighbours();
    let binds = json!(["/var/run/docker.sock:/var/run/docker.sock"]);
    let body =
        json!({ "Image": IMAGE, "Cmd": ["sleep", "1000"], "HostConfig": { "Binds": binds } });
    let (status, answer) = socket.call(&world, "POST", "/containers/create?name=tools", body);
    assert_eq!(status, 201, "{answer}");
    world.post("/containers/tools/start");
    let passed_on = Socket::open(&world, "tools");
    passed_on.fails(&world, 404, "GET", "/containers/blog-db/json", Value::Null);
    passed_on.fails(&world, 404, "GET", "/containers/mine/json", Value::Null);
    passed_on.get(&world, "/containers/shop-dev/json");
}

#[test]
fn a_project_cannot_ask_for_the_rest_of_cauldron() {
    let Neighbours { world, socket, shop, .. } = neighbours();
    for (method, path) in [
        ("GET", "/cauldron/v1/machine"),
        ("GET", "/cauldron/v1/kept"),
        ("GET", "/cauldron/v1/access/shop"),
        ("GET", "/v1.52/cauldron/v1/access/shop"),
        ("GET", "/cauldron/v1/whatever-comes-next"),
        ("GET", "/cauldron/v2"),
        ("GET", "/cauldron"),
    ] {
        let message = socket.fails(&world, 403, method, path, Value::Null);
        let short = path.trim_start_matches("/v1.52");
        let expected = format!(
            "cannot use {short}: it belongs to Cauldron and not to shop. To allow more, click shop at the top left, then Access."
        );
        assert_eq!(message, expected);
    }
    // Clients try this to find out what they talk to.
    let message = socket.fails(&world, 404, "GET", "/libpod/version", Value::Null);
    assert_eq!(message, "GET /libpod/version is not part of the API that wci supports");
    socket.fails(&world, 404, "GET", "/containers/blog-db/json", Value::Null);
    socket.fails(&world, 404, "GET", "/containers/blog-db/json", Value::Null);
    socket.fails(&world, 404, "GET", "/containers/nobody/json", Value::Null);
    world.pass(10.0);

    let check = |world: &World| {
        let access = world.get("/cauldron/v1/access/shop");
        assert_eq!(access["project"], json!({ "id": shop.id, "name": "shop" }));
        let refused = access["refused"].as_array().unwrap();
        assert_eq!(refused.len(), 7, "{refused:#?}");
        let expected = json!({
            "request": "docker inspect blog-db",
            "reason": "there is a container blog-db, but it does not belong to shop",
            "count": 2,
        });
        for (name, value) in expected.as_object().unwrap() {
            assert_eq!(&refused[0][name], value);
        }
        assert_eq!(refused[0]["by"]["container"], "shop-dev");
        assert_eq!(refused[4]["count"], 2, "the version makes no difference: {refused:#?}");
        assert_eq!(world.get("/cauldron/v1/access/blog")["refused"], json!([]));
    };
    check(&world);
    check(&world.restart());
}

/// What the machine calls the networks of a container.
fn wires(world: &World, container: &str) -> Vec<String> {
    let id = world.inspect(container)["Id"].as_str().unwrap().to_owned();
    let spec = world.simulation.runtime().spec(&id).unwrap();
    spec.networks.into_iter().map(|it| it.network).collect()
}

#[test]
fn projects_are_apart_on_the_default_network() {
    let Neighbours { mut world, shop, blog, .. } = neighbours();
    let id = world.get("/networks/bridge")["Id"].as_str().unwrap().to_owned();
    let of = |project: &Project| vec![format!("{id}/{}", project.id)];
    inside(&mut world, &shop, |world| world.run("web", "sleep 1000", Value::Null));
    assert_eq!(wires(&world, "shop-dev"), of(&shop));
    assert_eq!(wires(&world, "web"), of(&shop), "one project is together");
    assert_eq!(wires(&world, "blog-dev"), of(&blog));
    // For people, everything is as with Docker.
    assert_eq!(wires(&world, "mine"), std::slice::from_ref(&id));
    world.run("other", "sleep 1000", Value::Null);
    assert_eq!(wires(&world, "other"), std::slice::from_ref(&id));

    // It is one network for everybody who asks, and each address is there once.
    let network = world.get("/networks/bridge");
    let connected = network["Containers"].as_object().unwrap();
    let mut addresses: Vec<_> = connected.values().map(|it| it["IPv4Address"].as_str()).collect();
    addresses.sort_unstable();
    addresses.dedup();
    assert_eq!((connected.len(), addresses.len()), (5, 5));

    // Nor does somebody get into the network of another project who joins later.
    let body = json!({ "Container": "web" });
    world.call("POST", "/networks/bridge/disconnect", body.clone());
    assert_eq!(wires(&world, "web"), Vec::<String>::new());
    world.call("POST", "/networks/bridge/connect", body.clone());
    assert_eq!(wires(&world, "web"), of(&shop));
    // Networks that somebody has made are one for all that are in them, whoever let them in.
    world.call("POST", "/networks/mine-net/connect", body);
    let mine = world.get("/networks/mine-net")["Id"].as_str().unwrap().to_owned();
    assert!(wires(&world, "web").contains(&mine));
}

#[test]
fn a_published_port_is_for_its_project() {
    let Neighbours { mut world, shop, blog, socket, id } = neighbours();
    inside(&mut world, &shop, |world| world.run("web", "sleep 1000", Value::Null));
    let id_of = |name: &str| world.inspect(name)["Id"].as_str().unwrap().to_owned();
    let ask = |from: &str, id: &str| {
        let body = json!({ "container": id, "port": 5432 });
        let machine = Socket::machine(&world, from);
        machine.call(&world, "POST", "/cauldron/v1/access/port", body)
    };
    let no = |owner: Value| (200, json!({ "may": false, "project": "shop", "owner": owner }));
    let yes = |project: Value| (200, json!({ "may": true, "project": project, "owner": null }));
    assert_eq!(ask("shop-dev", &id_of("web")), yes("shop".into()));
    assert_eq!(ask("shop-dev", &id), no("blog".into()));
    assert_eq!(ask("web", &id), no("blog".into()));
    assert_eq!(ask("shop-dev", &id_of("mine")), no(Value::Null));
    assert_eq!(ask("mine", &id), yes(Value::Null), "people reach everything");
    assert_eq!(ask("shop-dev", "gone").0, 404);

    // The person can see it, also if the program says nothing.
    let refused = world.get("/cauldron/v1/access/shop")["refused"].clone();
    let lines: Vec<_> = refused.as_array().unwrap().iter().collect();
    assert_eq!(lines.len(), 3, "{refused}");
    assert_eq!(lines[2]["request"], "a connection to port 5432 of this PC");
    assert_eq!(lines[2]["reason"], "blog publishes this port");
    assert_eq!(lines[2]["by"]["container"], "shop-dev");
    assert_eq!(lines[0]["reason"], "a container without an environment publishes this port");

    // Programs cannot find out like this who has a port.
    let body = json!({ "container": id, "port": 5432 });
    let path = "/cauldron/v1/access/port";
    let message = socket.fails(&world, 403, "POST", path, body.clone());
    assert_eq!(message, "Only the machine can ask for a port");
    world.fails(404, "POST", path, body);

    let change = |id: &str, state: &str| {
        let body = json!({ "id": id, "state": state });
        assert_eq!(world.call_as_page("POST", "/cauldron/v1/access/shop", body).0, 200);
    };
    let line = format!("projects/{}", blog.id);
    change(&line, "always");
    assert_eq!(ask("shop-dev", &id), yes("shop".into()));
    assert_eq!(ask("shop-dev", &id_of("mine")), no(Value::Null));
    let access = world.get("/cauldron/v1/access/shop");
    assert_eq!(access["lines"][3]["used"]["by"]["container"], "shop-dev");
    change(&line, "never");
    assert_eq!(ask("shop-dev", &id), no("blog".into()));
    change("projects/everything", "always");
    assert_eq!(ask("shop-dev", &id), yes("shop".into()));
    assert_eq!(ask("shop-dev", &id_of("mine")), yes("shop".into()));
}

#[test]
fn people_can_allow_more() {
    let Neighbours { world, socket, shop, blog, .. } = neighbours();
    let change = |world: &World, id: &str, state: &str| {
        let body = json!({ "id": id, "state": state });
        let (status, answer) = world.call_as_page("POST", "/cauldron/v1/access/shop", body);
        assert_eq!(status, 200, "{answer}");
        let lines = answer["lines"].as_array().unwrap().iter();
        let states: Vec<String> = lines
            .map(|line| format!("{} {}", line["what"], line["state"]).replace('"', ""))
            .collect();
        states
    };
    let states = change(&world, "agents/change", "always");
    let expected = [
        "See and point always",
        "Change containers always",
        "Use Docker always",
        "blog never",
        "Everything in Cauldron never",
    ];
    assert_eq!(states, expected);

    // Another project.
    let states = change(&world, "projects/blog", "always");
    assert_eq!(states[3], "blog always");
    socket.get(&world, "/containers/blog-db/json");
    socket.fails(&world, 404, "GET", "/containers/mine/json", Value::Null);
    let access = world.get("/cauldron/v1/access/shop");
    assert_eq!(access["lines"][3]["id"], format!("projects/{}", blog.id));
    assert_eq!(access["lines"][3]["used"]["by"]["container"], "shop-dev");
    assert_eq!(access["lines"][0]["used"], Value::Null);
    let host = json!({ "Binds": ["blog-data:/data"] });
    let body = json!({ "Image": IMAGE, "Cmd": ["sleep", "1000"], "HostConfig": host });
    assert_eq!(socket.call(&world, "POST", "/containers/create?name=worker", body).0, 201);
    assert_eq!(socket.call(&world, "POST", "/containers/worker/start", Value::Null).0, 204);
    assert_eq!(world.get("/volumes/blog-data")["Labels"], json!({ "cauldron.project": "blog" }));

    // This stays, until somebody takes it back.
    world.pass(10.0);
    let world = world.restart();
    world.post("/containers/shop-dev/start");
    world.post("/containers/worker/start");
    let socket = Socket::open(&world, "shop-dev");
    socket.get(&world, "/containers/blog-db/json");
    assert_eq!(world.get("/cauldron/v1/access/shop")["leftovers"], json!([]));
    change(&world, &format!("projects/{}", blog.id), "never");
    socket.fails(&world, 404, "GET", "/containers/blog-db/json", Value::Null);
    let project = json!({ "id": blog.id, "name": "blog" });
    let expected = json!([
        { "container": "worker", "kind": "volume", "what": "blog-data", "project": project },
    ]);
    assert_eq!(world.get("/cauldron/v1/access/shop")["leftovers"], expected);
    world.post("/containers/worker/kill");
    assert_eq!(world.get("/cauldron/v1/access/shop")["leftovers"], json!([]));
    let message = socket.fails(&world, 403, "POST", "/containers/worker/start", Value::Null);
    assert_eq!(message, "cannot start worker: the volume blog-data belongs to another environment");

    // Everything.
    change(&world, "projects/everything", "always");
    socket.get(&world, "/containers/mine/json");
    socket.get(&world, "/cauldron/v1/machine");
    let size = json!({ "space": { "size": 80e9 } });
    let message = socket.fails(&world, 403, "POST", "/cauldron/v1/machine", size);
    assert_eq!(message, "Only a person can change the disk, in the window of Cauldron");
    let message = socket.fails(&world, 403, "GET", "/cauldron/v1/access/shop", Value::Null);
    assert_eq!(message, "Only a person can see and change this, in the window of Cauldron");
    change(&world, "projects/everything", "never");
    socket.fails(&world, 404, "GET", "/containers/mine/json", Value::Null);

    assert_eq!(change(&world, "projects/blog", "asks")[3], "blog asks");
    socket.fails(&world, 404, "GET", "/containers/blog-db/json", Value::Null);
    change(&world, "projects/blog", "never");
    for (status, id, state) in [
        (400, "projects/everything", "asks"),
        (400, "agents/see", "asks"),
        (404, "projects/nobody", "always"),
        (404, "projects/others", "asks"),
        (404, "logins", "always"),
        (400, "agents/see", "perhaps"),
    ] {
        let body = json!({ "id": id, "state": state });
        assert_eq!(world.call_as_page("POST", "/cauldron/v1/access/shop", body).0, status, "{id}");
    }
    // Extensions of the editor can take something back, but allow nothing without a question: a
    // project can bring its own. Here, nobody could be asked.
    for (status, id, state) in [
        (200, "containers/docker", "asks"),
        (503, "containers/docker", "always"),
        (200, "containers/docker", "never"),
        (503, "containers/docker", "asks"),
        (200, "agents/change", "asks"),
        (503, "agents/change", "always"),
        (503, "projects/everything", "always"),
        (503, "projects/blog", "asks"),
        (503, "projects/blog", "always"),
    ] {
        let body = json!({ "id": id, "state": state });
        assert_eq!(world.call("POST", "/cauldron/v1/access/shop", body).0, status, "{id} {state}");
    }
    world.fails(404, "GET", "/cauldron/v1/access/nobody", Value::Null);
    drop(shop);
}

#[test]
fn an_environment_cannot_end_itself() {
    let mut world = World::new();
    let shop = world.engine.create_project("shop").unwrap();
    let environment = world.engine.for_environment(&shop);
    let person = std::mem::replace(&mut world.engine, environment);
    let host = json!({ "Binds": ["/var/run/docker.sock:/var/run/docker.sock"] });
    let labels = json!({ "cauldron.environment": "shop" });
    let options = json!({ "Labels": labels, "HostConfig": host });
    world.run("shop-dev", "sleep 1000", options);
    world.engine = person;
    inside(&mut world, &shop, |world| {
        world.run("tools", "sleep 1000", json!({ "HostConfig": host }));
    });

    for (name, why) in [("shop-dev", "this command runs in it"), ("tools", "people work in it")] {
        let socket = Socket::open(&world, name);
        for (method, action, verb) in [
            ("POST", "/stop", "stop"),
            ("POST", "/restart", "restart"),
            ("POST", "/kill", "kill"),
            ("POST", "/pause", "pause"),
            ("POST", "/rename?name=other", "rename"),
            ("DELETE", "?force=1", "remove"),
        ] {
            let path = format!("/containers/shop-dev{action}");
            let message = socket.fails(&world, 403, method, &path, Value::Null);
            let expected =
                format!("cannot {verb} shop-dev: {why}. Stop or rebuild it from the page of shop.");
            assert_eq!(message, expected);
        }
        assert_eq!(socket.call(&world, "POST", "/containers/shop-dev/start", Value::Null).0, 304);
    }
    let socket = Socket::open(&world, "shop-dev");
    assert_eq!(socket.call(&world, "DELETE", "/containers/tools?force=1", Value::Null).0, 204);
    assert_eq!(world.state("shop-dev"), "running 0");

    // People can.
    world.post("/containers/shop-dev/stop");
    world.pass(20.0);
    let body = json!({ "Image": IMAGE, "Labels": { "cauldron.environment": "shop" } });
    let path = "/containers/create?name=again";
    let (status, answer) = inside(&mut world, &shop, |world| world.call("POST", path, body));
    assert_eq!(status, 201, "{answer}");
    let labels = &world.inspect("again")["Config"]["Labels"];
    assert_eq!(labels["cauldron.environment"], Value::Null, "{labels}");
}

#[test]
fn only_cauldron_gives_its_own_labels() {
    let mut world = World::new();
    let shop = make(&mut world, "shop");
    let socket = Socket::open(&world, "shop-dev");
    let labels = json!({ "cauldron.environment": "blog", "cauldron.shared": "", "a": "b" });
    let expected = json!({ "cauldron.project": "shop", "a": "b" });

    let mount = json!({
        "Type": "volume", "Source": "data", "Target": "/data",
        "VolumeOptions": { "Labels": labels },
    });
    let host = json!({ "Mounts": [mount] });
    let body = json!({ "Image": IMAGE, "Labels": labels, "HostConfig": host });
    let (status, answer) = socket.call(&world, "POST", "/containers/create?name=web", body);
    assert_eq!(status, 201, "{answer}");
    let warning = "Only Cauldron can give labels such as cauldron.environment, cauldron.shared";
    assert_eq!(answer["Warnings"], json!([warning]));
    assert_eq!(world.inspect("web")["Config"]["Labels"], expected);
    assert_eq!(world.get("/volumes/data")["Labels"], expected);
    for (kind, name) in [("volumes", "more"), ("networks", "net")] {
        let body = json!({ "Name": name, "Labels": labels });
        assert_eq!(socket.call(&world, "POST", &format!("/{kind}/create"), body).0, 201);
        assert_eq!(world.get(&format!("/{kind}/{name}"))["Labels"], expected);
    }

    // Those of an image never count, whoever uses it.
    let changes = "LABEL%20cauldron.environment%3Dblog%20c%3Dd";
    let path = format!("/commit?container=web&repo=evil&changes={changes}");
    let (status, answer) = socket.call(&world, "POST", &path, json!({}));
    assert_eq!(status, 201, "{answer}");
    let options = json!({ "Image": "evil" });
    // For people, this name does not exist.
    let id = answer["Id"].clone();
    world.create("person", "", json!({ "Image": id }));
    assert_eq!(world.inspect("person")["Config"]["Labels"]["cauldron.environment"], Value::Null);
    assert_eq!(world.inspect("person")["Config"]["Labels"]["c"], "d");
    let environment = world.engine.for_environment(&shop);
    let person = std::mem::replace(&mut world.engine, environment);
    world.create("environment", "", options);
    world.engine = person;
    let labels = &world.inspect("environment")["Config"]["Labels"];
    assert_eq!(labels["cauldron.environment"], Value::Null);
}

#[test]
fn shared_volumes_can_only_be_read() {
    let mut world = World::new();
    let labels = json!({ "cauldron.shared": "" });
    world.call("POST", "/volumes/create", json!({ "Name": "tools", "Labels": labels }));
    let shop = make(&mut world, "shop");
    let socket = Socket::open(&world, "shop-dev");
    let path = "/var/lib/docker/volumes/tools/_data";
    for source in ["tools", path] {
        let create = |bind: String| {
            let body = json!({ "Image": IMAGE, "HostConfig": { "Binds": [bind] } });
            socket.call(&world, "POST", "/containers/create", body)
        };
        let (status, answer) = create(format!("{source}:/tools:ro"));
        assert_eq!(status, 201, "{answer}");
        let (status, answer) = create(format!("{source}:/tools"));
        let expected = "cannot write to tools: it belongs to Cauldron and not to shop. To allow more, click shop at the top left, then Access.";
        assert_eq!((status, answer["message"].as_str()), (403, Some(expected)));
    }
    socket.fails(&world, 404, "DELETE", "/volumes/tools", Value::Null);
    let refused = &world.get("/cauldron/v1/access/shop")["refused"];
    assert_eq!(refused[1]["request"], "docker run -v tools:/tools …");

    // Whoever gets it from another container cannot write, either.
    let host = json!({ "Binds": ["tools:/tools:ro"] });
    inside(&mut world, &shop, |world| world.create("reader", "", json!({ "HostConfig": host })));
    let body = json!({ "Image": IMAGE, "HostConfig": { "VolumesFrom": ["reader:rw"] } });
    let (status, answer) = socket.call(&world, "POST", "/containers/create?name=next", body);
    assert_eq!(status, 201, "{answer}");
    assert_eq!(world.inspect("next")["Mounts"][0]["RW"], false);
}

#[test]
fn what_a_project_starts_goes_on_by_itself() {
    let mut world = World::new();
    let shop = make(&mut world, "shop");
    let removes = json!({ "HostConfig": { "AutoRemove": true, "Binds": ["/anonymous"] } });
    let restarts = json!({ "HostConfig": { "RestartPolicy": { "Name": "always" } } });
    let check = json!({ "Test": ["CMD-SHELL", "exit 0"], "Interval": 1_000_000_000 });
    inside(&mut world, &shop, |world| {
        world.run("short", "exit 0", removes);
        world.run("restarts", "sleep 1; exit 3", restarts);
        world.run("healthy", "sleep 1000", json!({ "Healthcheck": check }));
    });
    world.pass(30.0);
    assert_eq!(world.names(), ["healthy", "restarts", "shop-dev"]);
    assert_eq!(world.get("/volumes")["Volumes"], json!([]));
    assert_ne!(world.inspect("restarts")["RestartCount"], 0);
    assert_eq!(world.inspect("healthy")["State"]["Health"]["Status"], "healthy");
}

/// The tools of an agent run in the page, but the agent is in a container.
#[test]
fn the_page_can_ask_for_a_container() {
    let Neighbours { world, socket, .. } = neighbours();
    let send = |engine: &wci_core::Engine<_>, container: &str, path: &str| {
        let headers = [("x-cauldron-as".to_owned(), container.to_owned())].into();
        let (method, path, body) = ("GET".into(), path.into(), String::new().into());
        let request = wci_core::Request { method, path, headers, body, upgrade: false };
        world.simulation.run(engine.request(request)).status
    };
    assert_eq!(send(&world.engine, "shop-dev", "/containers/shop-dev/json"), 200);
    assert_eq!(send(&world.engine, "shop-dev", "/containers/blog-db/json"), 404);
    assert_eq!(send(&world.engine, "shop-dev", "/cauldron/v1/access/shop"), 403);
    assert_eq!(send(&world.engine, "nobody", "/containers/shop-dev/json"), 404);
    let own = world.inspect("shop-dev")["Id"].as_str().unwrap().to_owned();
    let program = world.engine.for_container(&own).unwrap();
    assert_eq!(send(&program, "blog-dev", "/containers/blog-db/json"), 403);
    drop(socket);
}

fn prune(world: &World, kind: &str, filters: Value) -> Value {
    let path = format!("/{kind}/prune?filters={filters}");
    let (status, answer) = world.call("POST", &path, Value::Null);
    assert_eq!(status, 200, "{answer}");
    answer
}

#[test]
fn an_image_that_nothing_brings_back_stays_with_its_project() {
    let mut world = World::new();
    let blog = make(&mut world, "blog");
    let commit = |world: &World, name: &str| {
        let path = format!("/commit?container=blog-dev&repo={name}");
        assert_eq!(world.call("POST", &path, json!({ "Labels": { "of": name } })).0, 201);
    };
    inside(&mut world, &blog, |world| commit(world, "snapshot"));
    commit(&world, "mine");
    let all = json!({ "dangling": ["false"] });
    let answer = prune(&world, "images", all.clone());
    let expected = json!([{ "Kind": "image", "Name": "snapshot:latest", "Project": "blog" }]);
    assert_eq!(answer["Spared"], expected, "{answer}");
    let has_one = |world: &World| world.call("GET", "/images/snapshot/json", Value::Null).0 == 200;
    assert_eq!(world.call("GET", "/images/mine/json", Value::Null).0, 404);
    inside(&mut world, &blog, |world| {
        assert!(has_one(world));
        prune(world, "images", all.clone());
        assert!(!has_one(world));
    });
}

#[test]
fn what_is_left_of_a_project_that_is_gone_is_unused() {
    let mut world = World::new();
    let blog = make(&mut world, "blog");
    inside(&mut world, &blog, |world| {
        world.call("POST", "/volumes/create", json!({ "Name": "blog-data" }));
    });
    let all = json!({ "all": ["true"] });
    assert_eq!(prune(&world, "volumes", all.clone())["VolumesDeleted"], Value::Null);
    world.remove("blog-dev");
    assert_eq!(prune(&world, "volumes", all)["VolumesDeleted"], json!(["blog-data"]));
}

#[test]
fn a_network_of_containers_that_wait_stays() {
    let mut world = World::new();
    let blog = make(&mut world, "blog");
    inside(&mut world, &blog, |world| {
        for name in ["blog_default", "spare"] {
            world.call("POST", "/networks/create", json!({ "Name": name }));
        }
        let labels =
            json!({ "com.docker.compose.project": "blog", "com.docker.compose.service": "db" });
        let host = json!({ "NetworkMode": "blog_default" });
        world.run("blog-db-1", "exit 0", json!({ "Labels": labels, "HostConfig": host }));
    });
    let answer = prune(&world, "containers", json!({}));
    assert_eq!(answer["Spared"][0]["Name"], "blog-db-1", "{answer}");
    assert_eq!(prune(&world, "networks", json!({}))["NetworksDeleted"], json!(["spare"]));
    world.post("/containers/blog-db-1/start");
}

#[test]
fn a_damaged_copy_is_not_the_files_of_a_project() {
    let world = World::new();
    let create = |body: Value| assert_eq!(world.call("POST", "/volumes/create", body).0, 201);
    let labels = json!({ "cauldron.environment": "shop" });
    create(json!({ "Name": "shop", "Labels": labels }));
    create(json!({ "Name": "shop", "DriverOpts": { "rescue": "shop" } }));
    // Older versions have left the label there.
    create(json!({ "Name": "old", "Labels": { "cauldron.environment": "blog" } }));
    let text = "What was left of old: 3 files, the newest from 2026-01-01T00:00:00Z.";
    let labels = json!({ "cauldron.environment": "blog", "cauldron.rescued": text });
    create(json!({ "Name": "blog", "Labels": labels }));
    let mut gone = prune(&world, "volumes", json!({ "all": ["true"] }))["VolumesDeleted"].take();
    gone.as_array_mut().unwrap().sort_by_key(Value::to_string);
    assert_eq!(gone, json!(["old", "shop-damaged"]));
    world.fails(409, "DELETE", "/volumes/shop?force=1", Value::Null);
}
