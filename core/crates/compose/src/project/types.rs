//! The parts of a project, as the Compose specification defines them. The order of the fields is
//! the one in which Docker Compose writes them.

use super::fields::{
    Always, Bytes, Command, DeviceCount, Duration, Environment, Field, FileMode, Format,
    HealthTest, Hosts, Limit, ManyOptions, OnByDefault, Reader, SshKeys, fields,
};
use crate::out::Out;
use crate::value::Node;
use std::collections::BTreeMap;

pub type Texts = BTreeMap<String, String>;
pub type Named<T> = BTreeMap<String, Option<T>>;

fields! {
    /// What a container can have, whether it belongs to a service, to a job or to a hook.
    struct Container {
        annotations: Texts,
        blkio_config: Option<BlockIo>,
        cap_add: Vec<String>,
        cap_drop: Vec<String>,
        cgroup_parent: String,
        cgroup: String,
        cpu_count: i64,
        cpu_percent: f32,
        cpu_period: i64,
        cpu_quota: i64,
        cpu_rt_period: i64,
        cpu_rt_runtime: i64,
        cpus: f32,
        cpuset: String,
        cpu_shares: i64,
        command: Command,
        configs: Vec<FileMount>,
        credential_spec: Option<CredentialSpec>,
        device_cgroup_rules: Vec<String>,
        devices: Vec<Device>,
        dns: Vec<String>,
        dns_opt: Vec<String>,
        dns_search: Vec<String>,
        domainname: String,
        entrypoint: Command,
        environment: Environment,
        env_file: Vec<EnvFile>,
        extra_hosts: Hosts,
        group_add: Vec<String>,
        gpus: Vec<DeviceRequest>,
        hostname: String,
        image: String,
        init: Option<bool>,
        ipc: String,
        isolation: String,
        labels: Texts,
        label_file: Vec<String>,
        logging: Option<Logging>,
        log_driver: String,
        log_opt: Texts,
        mem_limit: Bytes,
        mem_reservation: Bytes,
        memswap_limit: Bytes,
        mem_swappiness: Bytes,
        mac_address: String,
        models: Named<ServiceModel>,
        network_mode: String,
        networks: Named<ServiceNetwork>,
        oom_kill_disable: bool,
        oom_score_adj: i64,
        pid: String,
        pids_limit: i64,
        platform: String,
        privileged: bool,
        pull_policy: String,
        pull_refresh_after: String,
        read_only: bool,
        runtime: String,
        secrets: Vec<FileMount>,
        security_opt: Vec<String>,
        shm_size: Bytes,
        stop_grace_period: Option<Duration>,
        stop_signal: String,
        storage_opt: Texts,
        sysctls: Texts,
        tmpfs: Vec<String>,
        ulimits: Named<Limit>,
        umask: Option<u32>,
        use_api_socket: bool,
        user: String,
        userns_mode: String,
        uts: String,
        volume_driver: String,
        volumes: Vec<ServiceVolume>,
        volumes_from: Vec<String>,
        working_dir: String,
    }

    /// What services and jobs have besides their container.
    struct Workload {
        build: Option<Build>,
        depends_on: Dependencies,
        dockerfile: String,
        expose: Vec<String>,
        healthcheck: Option<HealthCheck>,
        ports: Vec<Port>,
        stdin_open: bool,
        tty: bool,
    }

    struct Service {
        profiles: Vec<String>,
        deploy: Option<Deploy>,
        develop: Option<Develop>,
        restart: String,
        scale: Option<i64>,
        attach: Option<bool>,
        container_name: String,
        provider: Option<Provider>,
        extends: Option<Extends>,
        external_links: Vec<String>,
        links: Vec<String>,
        net: String,
        pre_start: Vec<PreStartHook>,
        post_start: Vec<Hook>,
        pre_stop: Vec<Hook>,
    } with {
        container: Container,
        workload: Workload,
    }

    /// Runs when somebody asks for it, or on a schedule.
    struct Job {
        profiles: Vec<String>,
        triggers: Option<Triggers>,
    } with {
        container: Container,
        workload: Workload,
    }

    struct Triggers {
        manual: Option<bool>,
        schedule: Vec<Schedule>,
    }

    struct Schedule {
        cron: String,
        timezone: String,
        concurrency: String,
        missed_fires: String,
    }

    /// A program outside of Docker that provides what the service stands for.
    struct Provider {
        kind = "type": String,
        options: ManyOptions,
    }

    struct Extends {
        file: String,
        service: String,
    }

    /// Runs in the container of the service.
    struct Hook {
        command: Command,
        user: String,
        privileged: bool,
        working_dir: String,
        environment: Environment,
    }

    /// Runs in a container of its own before the service starts.
    struct PreStartHook {} with {
        container: Container,
    } and {
        per_replica: bool,
    }

    struct BlockIo {
        weight: u16,
        weight_device: Vec<DeviceWeight>,
        device_read_bps: Vec<DeviceRate>,
        device_read_iops: Vec<DeviceRate>,
        device_write_bps: Vec<DeviceRate>,
        device_write_iops: Vec<DeviceRate>,
    }

    struct Device {
        source: String,
        target: String,
        permissions: String,
    }

    struct DeviceRequest {
        capabilities: Vec<String>,
        driver: String,
        count: DeviceCount,
        device_ids: Vec<String>,
        options: Texts,
    }

    struct EnvFile {
        path: String,
        required: OnByDefault,
        format: String,
    }

    struct Logging {
        driver: String,
        options: Texts,
    }

    struct CredentialSpec {
        config: String,
        file: String,
        registry: String,
    }

    /// Where a config or a secret is in the container.
    struct FileMount {
        source: String,
        target: String,
        uid: String,
        gid: String,
        mode: Option<FileMode>,
    }

    struct ServiceModel {
        endpoint_var: String,
        model_var: String,
    }

    struct ServiceNetwork {
        aliases: Vec<String>,
        driver_opts: Texts,
        gw_priority: i64,
        interface_name: String,
        ipv4_address: String,
        ipv6_address: String,
        link_local_ips: Vec<String>,
        mac_address: String,
        priority: i64,
        use_service_name_alias: Option<bool>,
    }

    struct ServiceVolume {
        kind = "type": String,
        source: String,
        target: String,
        read_only: bool,
        consistency: String,
        bind: Option<Bind>,
        volume: Option<VolumeOptions>,
        tmpfs: Option<Tmpfs>,
        image: Option<ImageOptions>,
    }

    struct Bind {
        selinux: String,
        propagation: String,
        create_host_path: OnByDefault,
        recursive: String,
    }

    struct VolumeOptions {
        labels: Texts,
        nocopy: bool,
        subpath: String,
    }

    struct Tmpfs {
        size: Bytes,
        mode: u32,
    }

    struct ImageOptions {
        subpath: String,
    }

    struct Port {
        name: String,
        mode: String,
        host_ip: String,
        target: u32,
        published: String,
        protocol: String,
        app_protocol: String,
    }

    struct HealthCheck {
        test: HealthTest,
        timeout: Option<Duration>,
        interval: Option<Duration>,
        retries: Option<u64>,
        start_period: Option<Duration>,
        start_interval: Option<Duration>,
        disable: bool,
    }

    struct Dependency {
        condition: String,
        restart: bool,
        required: Always<bool>,
    }

    struct Build {
        context: String,
        dockerfile: String,
        dockerfile_inline: String,
        entitlements: Vec<String>,
        args: Environment,
        provenance: String,
        sbom: String,
        ssh: SshKeys,
        labels: Texts,
        cache_from: Vec<String>,
        cache_to: Vec<String>,
        no_cache: bool,
        no_cache_filter: Vec<String>,
        additional_contexts: Texts,
        pull: bool,
        extra_hosts: Hosts,
        isolation: String,
        network: String,
        target: String,
        secrets: Vec<FileMount>,
        shm_size: Bytes,
        tags: Vec<String>,
        ulimits: Named<Limit>,
        platforms: Vec<String>,
        privileged: bool,
    }

    struct Develop {
        watch: Vec<Watch>,
    }

    struct Watch {
        path: Always<String>,
        action: Always<String>,
        target: String,
        exec: Hook,
        include: Vec<String>,
        ignore: Vec<String>,
        initial_sync: bool,
    }

    struct Deploy {
        mode: String,
        replicas: Option<i64>,
        labels: Texts,
        update_config: Option<Update>,
        rollback_config: Option<Update>,
        resources: Resources,
        restart_policy: Option<RestartPolicy>,
        placement: Placement,
        endpoint_mode: String,
    }

    struct Update {
        parallelism: Option<u64>,
        delay: Duration,
        failure_action: String,
        monitor: Duration,
        max_failure_ratio: f32,
        order: String,
    }

    struct Resources {
        limits: Option<Resource>,
        reservations: Option<Resource>,
    }

    struct Resource {
        cpus: f32,
        memory: Bytes,
        pids: i64,
        devices: Vec<DeviceRequest>,
        generic_resources: Vec<GenericResource>,
    }

    struct GenericResource {
        discrete_resource_spec: Option<DiscreteResource>,
    }

    struct RestartPolicy {
        condition: String,
        delay: Option<Duration>,
        max_attempts: Option<u64>,
        window: Option<Duration>,
    }

    struct Placement {
        constraints: Vec<String>,
        preferences: Vec<Preference>,
        max_replicas_per_node: u64,
    }

    struct Preference {
        spread: String,
    }

    struct Network {
        name: String,
        driver: String,
        driver_opts: Texts,
        ipam: Ipam,
        external: bool,
        internal: bool,
        attachable: bool,
        labels: Texts,
        enable_ipv4: Option<bool>,
        enable_ipv6: Option<bool>,
    }

    /// How a network gives out addresses.
    struct Ipam {
        driver: String,
        config: Vec<Subnet>,
        options: Texts,
    }

    struct Subnet {
        subnet: String,
        gateway: String,
        ip_range: String,
        aux_addresses: Texts,
    }

    struct Volume {
        name: String,
        driver: String,
        driver_opts: Texts,
        external: bool,
        labels: Texts,
    }

    struct Model {
        name: String,
        model: String,
        context_size: i64,
        runtime_flags: Vec<String>,
    }
}

/// The services that have to be there before this one, by their names.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Dependencies(pub BTreeMap<String, Dependency>);

impl Field for Dependencies {
    fn read(node: &Node, reader: &mut Reader) -> Dependencies {
        Dependencies(super::fields::read_named(node, reader))
    }

    fn write(&self, format: Format) -> Out {
        Out::map(self.0.iter().map(|(name, value)| (name, value.write(format))))
    }

    fn is_unset(&self, _: Format) -> bool {
        self.0.is_empty()
    }
}

/// Structs whose fields Docker Compose always writes, and with other names in JSON.
macro_rules! plain {
    ($($(#[$about:meta])* struct $name:ident { $($field:ident = $json:literal : $type:ty,)* })*) => {$(
        $(#[$about])*
        #[derive(Clone, Debug, Default, PartialEq)]
        pub struct $name {
            $(pub $field: $type,)*
        }

        impl Field for $name {
            fn read(node: &Node, reader: &mut Reader) -> $name {
                $name {
                    $($field: node.get(stringify!($field)).map_or_else(Default::default, |node| {
                        reader.key(stringify!($field), |reader| Field::read(node, reader))
                    }),)*
                }
            }

            fn write(&self, format: Format) -> Out {
                let name = |yaml: &str, json: &str| match format {
                    Format::Yaml => yaml.to_string(),
                    Format::Json => json.to_string(),
                };
                Out::Fields(vec![
                    $((name(stringify!($field), $json), self.$field.write(format)),)*
                ])
            }

            fn is_unset(&self, _: Format) -> bool {
                false
            }
        }
    )*};
}

plain! {
    struct DeviceWeight {
        path = "Path": String,
        weight = "Weight": u16,
    }

    struct DeviceRate {
        path = "Path": String,
        rate = "Rate": Bytes,
    }

    struct DiscreteResource {
        kind = "kind": String,
        value = "value": i64,
    }
}

/// A config or a secret of the project.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FileObject {
    pub name: String,
    pub file: String,
    pub environment: String,
    pub content: String,
    /// The value of a secret from the environment. Nothing prints it.
    pub secret: Option<String>,
    pub external: bool,
    pub labels: Texts,
    pub driver: String,
    pub driver_opts: Texts,
    pub template_driver: String,
    pub extensions: crate::value::Map,
}

fields! {
    struct FileFields {
        name: String,
        file: String,
        environment: String,
        content: String,
        external: bool,
        labels: Texts,
        driver: String,
        driver_opts: Texts,
        template_driver: String,
    }
}

impl Field for FileObject {
    fn read(node: &Node, reader: &mut Reader) -> FileObject {
        let mut fields = FileFields::read(node, reader);
        let secret = fields.extensions.remove(crate::load::SECRET);
        FileObject {
            name: fields.name,
            file: fields.file,
            environment: fields.environment,
            content: fields.content,
            secret: secret.map(|node| node.value.to_string()),
            external: fields.external,
            labels: fields.labels,
            driver: fields.driver,
            driver_opts: fields.driver_opts,
            template_driver: fields.template_driver,
            extensions: fields.extensions,
        }
    }

    fn write(&self, format: Format) -> Out {
        let from_environment = !self.environment.is_empty();
        FileFields {
            name: self.name.clone(),
            file: self.file.clone(),
            environment: self.environment.clone(),
            content: if from_environment { String::new() } else { self.content.clone() },
            external: self.external,
            labels: self.labels.clone(),
            driver: self.driver.clone(),
            driver_opts: self.driver_opts.clone(),
            template_driver: self.template_driver.clone(),
            extensions: self.extensions.clone(),
        }
        .write(format)
    }

    fn is_unset(&self, _: Format) -> bool {
        false
    }
}
