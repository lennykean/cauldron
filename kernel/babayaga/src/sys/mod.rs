//! `/sys`: what programs find out there about processors, memory and interfaces, and the
//! limits of their container.
//!
//! On Linux, this shows every device and driver. Here is only what programs in containers
//! really read: language runtimes count processors, databases look at huge pages, and the
//! small tools list disks and interfaces.

pub mod groups;

use crate::abi::{EINVAL, ENOENT, EOPNOTSUPP};
use crate::container::Container;
use crate::file_system::{Attributes, Kind};
use crate::generated::*;
use crate::gossamer::interfaces::LOOPBACK;
use crate::gossamer::netlink::{Description, each_link};
use crate::gossamer::traffic::total;
use crate::mounts::{self, How, Instance, NO_DEVICES, NO_PROGRAMS, NO_SET_ID, READ_ONLY, Type};
use crate::paths;
use crate::proc::machine;
use crate::settings::PROCESSORS;
use crate::{Error, Result};

static TREE: Tree = Tree {
    tables: &[LINES],
    exists,
    above: |_| Ok((0, "", 0)),
    may_open: |_| Ok(()),
    describe,
    poll: poll_news,
};

const fn folder(path: &'static str) -> Line {
    Line::directory(path).with(0o755)
}

const fn numbered(path: &'static str, numbers: &'static dyn Numbers) -> Line {
    Line::new(path, 0o755, Content::Numbered(numbers))
}

/// Mounts `/sys`, with the control groups in it.
pub fn mount(container: &'static Container) -> Result<()> {
    let flags = NO_SET_ID | NO_DEVICES | NO_PROGRAMS;
    let files = Generated::create(container, &TREE);
    mounts::mount(
        container,
        Instance::generated(files, Type::SYSTEM),
        b"/sys",
        How { flags, ..How::default() },
    )?;
    let files = Generated::create(container, &groups::TREE);
    let how = How { flags, source: b"cgroup", ..How::default() };
    mounts::mount(container, Instance::generated(files, Type::CONTROL_GROUPS), b"/sys/fs/cgroup", how)
}

/// After this, nobody can change anything there, and what Docker hides is hidden.
pub fn protect(container: &'static Container) -> Result<()> {
    let root = container.mounts.root();
    for path in [&b"/sys"[..], b"/sys/fs/cgroup"] {
        let mount = paths::find(&crate::process::HOST, &root, path)?.mount.clone();
        mount.set_flags(mount.flags() | READ_ONLY);
    }
    mounts::hide(container, b"/sys/firmware")
}

const LINES: &[Line] = &[
    Line::directory(""),
    folder("block"),
    folder("bus"),
    folder("bus/pci"),
    folder("bus/pci/devices"),
    folder("bus/usb"),
    folder("bus/usb/devices"),
    folder("class"),
    folder("class/block"),
    folder("class/dmi"),
    Line::symlink("class/dmi/id", "../../devices/virtual/dmi/id"),
    folder("class/hwmon"),
    folder("class/mem"),
    folder("class/misc"),
    numbered("class/net", &Links),
    Line::link("class/net/*", |about, text| {
        text.add(b"../../devices/virtual/net/");
        Links.write_name(about, about.number, text);
        Ok(())
    }),
    folder("class/power_supply"),
    folder("class/thermal"),
    folder("class/tty"),
    folder("dev"),
    folder("dev/block"),
    folder("dev/char"),
    folder("devices"),
    folder("devices/system"),
    folder("devices/system/clocksource"),
    folder("devices/system/clocksource/clocksource0"),
    Line::text("devices/system/clocksource/clocksource0/available_clocksource", |_, text| {
        put!(text, "{} \n", clock_source());
        Ok(())
    }),
    Line::text("devices/system/clocksource/clocksource0/current_clocksource", |_, text| {
        put!(text, "{}\n", clock_source());
        Ok(())
    })
    .with(0o644),
    numbered("devices/system/cpu", &Processors),
    folder("devices/system/cpu/*"),
    folder("devices/system/cpu/*/cache"),
    folder("devices/system/cpu/*/cache/index0"),
    Line::fixed("devices/system/cpu/*/cache/index0/coherency_line_size", "64\n"),
    Line::fixed("devices/system/cpu/*/cache/index0/level", "1\n"),
    Line::fixed("devices/system/cpu/*/cache/index0/number_of_sets", "64\n"),
    Line::text("devices/system/cpu/*/cache/index0/shared_cpu_list", own_number),
    Line::text("devices/system/cpu/*/cache/index0/shared_cpu_map", own_mask),
    Line::fixed("devices/system/cpu/*/cache/index0/size", "32K\n"),
    Line::fixed("devices/system/cpu/*/cache/index0/type", "Data\n"),
    Line::fixed("devices/system/cpu/*/cache/index0/ways_of_associativity", "8\n"),
    folder("devices/system/cpu/*/cache/index1"),
    Line::fixed("devices/system/cpu/*/cache/index1/coherency_line_size", "64\n"),
    Line::fixed("devices/system/cpu/*/cache/index1/level", "1\n"),
    Line::fixed("devices/system/cpu/*/cache/index1/number_of_sets", "64\n"),
    Line::text("devices/system/cpu/*/cache/index1/shared_cpu_list", own_number),
    Line::text("devices/system/cpu/*/cache/index1/shared_cpu_map", own_mask),
    Line::fixed("devices/system/cpu/*/cache/index1/size", "32K\n"),
    Line::fixed("devices/system/cpu/*/cache/index1/type", "Instruction\n"),
    Line::fixed("devices/system/cpu/*/cache/index1/ways_of_associativity", "8\n"),
    folder("devices/system/cpu/*/cache/index2"),
    Line::fixed("devices/system/cpu/*/cache/index2/coherency_line_size", "64\n"),
    Line::fixed("devices/system/cpu/*/cache/index2/level", "2\n"),
    Line::fixed("devices/system/cpu/*/cache/index2/number_of_sets", "512\n"),
    Line::text("devices/system/cpu/*/cache/index2/shared_cpu_list", own_number),
    Line::text("devices/system/cpu/*/cache/index2/shared_cpu_map", own_mask),
    Line::fixed("devices/system/cpu/*/cache/index2/size", "256K\n"),
    Line::fixed("devices/system/cpu/*/cache/index2/type", "Unified\n"),
    Line::fixed("devices/system/cpu/*/cache/index2/ways_of_associativity", "8\n"),
    folder("devices/system/cpu/*/cache/index3"),
    Line::fixed("devices/system/cpu/*/cache/index3/coherency_line_size", "64\n"),
    Line::fixed("devices/system/cpu/*/cache/index3/level", "3\n"),
    Line::fixed("devices/system/cpu/*/cache/index3/number_of_sets", "8192\n"),
    Line::text("devices/system/cpu/*/cache/index3/shared_cpu_list", all_numbers),
    Line::text("devices/system/cpu/*/cache/index3/shared_cpu_map", all_masks),
    Line::fixed("devices/system/cpu/*/cache/index3/size", "8192K\n"),
    Line::fixed("devices/system/cpu/*/cache/index3/type", "Unified\n"),
    Line::fixed("devices/system/cpu/*/cache/index3/ways_of_associativity", "16\n"),
    Line::fixed("devices/system/cpu/*/cpu_capacity", "1024\n"),
    Line::symlink("devices/system/cpu/*/node0", "../../node/node0"),
    Line::fixed("devices/system/cpu/*/online", "1\n").with(0o644),
    folder("devices/system/cpu/*/regs"),
    folder("devices/system/cpu/*/regs/identification"),
    // The same as in `/proc/cpuinfo`: no maker, architecture 8.
    Line::fixed("devices/system/cpu/*/regs/identification/midr_el1", "0x00000000000f0000\n"),
    Line::fixed("devices/system/cpu/*/regs/identification/revidr_el1", "0x0000000000000000\n"),
    folder("devices/system/cpu/*/topology"),
    Line::text("devices/system/cpu/*/topology/cluster_cpus", own_mask),
    Line::text("devices/system/cpu/*/topology/cluster_cpus_list", own_number),
    Line::fixed("devices/system/cpu/*/topology/cluster_id", "-1\n"),
    Line::text("devices/system/cpu/*/topology/core_cpus", own_mask),
    Line::text("devices/system/cpu/*/topology/core_cpus_list", own_number),
    Line::text("devices/system/cpu/*/topology/core_id", own_number),
    Line::text("devices/system/cpu/*/topology/core_siblings", all_masks),
    Line::text("devices/system/cpu/*/topology/core_siblings_list", all_numbers),
    Line::text("devices/system/cpu/*/topology/package_cpus", all_masks),
    Line::text("devices/system/cpu/*/topology/package_cpus_list", all_numbers),
    Line::fixed("devices/system/cpu/*/topology/physical_package_id", "0\n"),
    Line::text("devices/system/cpu/*/topology/thread_siblings", own_mask),
    Line::text("devices/system/cpu/*/topology/thread_siblings_list", own_number),
    Line::fixed("devices/system/cpu/isolated", "\n"),
    Line::fixed("devices/system/cpu/kernel_max", "511\n"),
    Line::fixed("devices/system/cpu/modalias", "cpu:type:aarch64:feature:,0000,0001,0007,0008\n"),
    Line::fixed("devices/system/cpu/nohz_full", "\n"),
    Line::fixed("devices/system/cpu/offline", "\n"),
    Line::text("devices/system/cpu/online", all_numbers),
    Line::text("devices/system/cpu/possible", all_numbers),
    Line::text("devices/system/cpu/present", all_numbers),
    folder("devices/system/cpu/smt"),
    Line::fixed("devices/system/cpu/smt/active", "0\n"),
    Line::fixed("devices/system/cpu/smt/control", "notimplemented\n").with(0o644),
    folder("devices/system/cpu/vulnerabilities"),
    Line::fixed("devices/system/cpu/vulnerabilities/gather_data_sampling", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/indirect_target_selection", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/itlb_multihit", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/l1tf", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/mds", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/meltdown", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/mmio_stale_data", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/reg_file_data_sampling", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/retbleed", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/spec_rstack_overflow", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/spec_store_bypass", "Vulnerable\n"),
    Line::fixed("devices/system/cpu/vulnerabilities/spectre_v1", SANITIZED),
    Line::fixed("devices/system/cpu/vulnerabilities/spectre_v2", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/srbds", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/tsa", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/tsx_async_abort", NOT_AFFECTED),
    Line::fixed("devices/system/cpu/vulnerabilities/vmscape", NOT_AFFECTED),
    folder("devices/system/node"),
    Line::fixed("devices/system/node/has_cpu", "0\n"),
    Line::fixed("devices/system/node/has_memory", "0\n"),
    Line::fixed("devices/system/node/has_normal_memory", "0\n"),
    numbered("devices/system/node/node0", &Processors),
    Line::link("devices/system/node/node0/*", |about, text| {
        put!(text, "../../cpu/cpu{}", about.number);
        Ok(())
    }),
    Line::text("devices/system/node/node0/cpulist", all_numbers),
    Line::text("devices/system/node/node0/cpumap", all_masks),
    Line::fixed("devices/system/node/node0/distance", "10\n"),
    Line::text("devices/system/node/node0/meminfo", machine::memory_of_node),
    Line::fixed("devices/system/node/node0/numastat", NODE_STATISTICS),
    Line::fixed("devices/system/node/online", "0\n"),
    Line::fixed("devices/system/node/possible", "0\n"),
    folder("devices/virtual"),
    folder("devices/virtual/dmi"),
    folder("devices/virtual/dmi/id"),
    Line::fixed("devices/virtual/dmi/id/bios_vendor", "Cauldron\n"),
    Line::fixed("devices/virtual/dmi/id/chassis_type", "1\n"),
    Line::fixed("devices/virtual/dmi/id/chassis_vendor", "Cauldron\n"),
    Line::fixed("devices/virtual/dmi/id/product_name", "Cauldron in a browser\n"),
    Line::fixed("devices/virtual/dmi/id/product_version", "1\n"),
    Line::fixed("devices/virtual/dmi/id/sys_vendor", "Cauldron\n"),
    numbered("devices/virtual/net", &Links),
    folder("devices/virtual/net/*"),
    Line::text("devices/virtual/net/*/addr_assign_type", |about, text| by_kind(about, "0", "3", text)),
    Line::fixed("devices/virtual/net/*/addr_len", "6\n"),
    Line::text("devices/virtual/net/*/address", |about, text| {
        link(about).map(|link| add_address(link.mac, text))
    }),
    Line::text("devices/virtual/net/*/broadcast", |about, text| {
        add_address(if about.number == LOOPBACK { [0; 6] } else { [0xff; 6] }, text);
        Ok(())
    }),
    Line::fixed("devices/virtual/net/*/carrier", "1\n").with(0o644),
    Line::text("devices/virtual/net/*/carrier_changes", |about, text| by_kind(about, "0", "2", text)),
    Line::text("devices/virtual/net/*/carrier_down_count", |about, text| by_kind(about, "0", "1", text)),
    Line::text("devices/virtual/net/*/carrier_up_count", |about, text| by_kind(about, "0", "1", text)),
    Line::fixed("devices/virtual/net/*/dev_id", "0x0\n"),
    Line::fixed("devices/virtual/net/*/dev_port", "0\n"),
    Line::fixed("devices/virtual/net/*/dormant", "0\n"),
    Line::text("devices/virtual/net/*/duplex", |about, text| only_for_networks(about, "full", text)),
    Line::text("devices/virtual/net/*/flags", |about, text| {
        // Only those that an administrator can set.
        put!(text, "{:#x}\n", link(about)?.flags & 0xffbf & !0x40);
        Ok(())
    })
    .with(0o644),
    Line::fixed("devices/virtual/net/*/ifalias", "").with(0o644),
    Line::text("devices/virtual/net/*/ifindex", index),
    Line::text("devices/virtual/net/*/iflink", index),
    Line::fixed("devices/virtual/net/*/link_mode", "0\n"),
    Line::text("devices/virtual/net/*/mtu", |about, text| {
        put!(text, "{}\n", link(about)?.mtu);
        Ok(())
    })
    .with(0o644),
    Line::text("devices/virtual/net/*/name_assign_type", |about, text| by_kind(about, "2", "4", text)),
    Line::fixed("devices/virtual/net/*/netdev_group", "0\n").with(0o644),
    Line::text("devices/virtual/net/*/operstate", |about, text| by_kind(about, "unknown", "up", text)),
    Line::text("devices/virtual/net/*/phys_port_id", |_, _| Err(Error(EOPNOTSUPP))),
    Line::text("devices/virtual/net/*/phys_port_name", |_, _| Err(Error(EOPNOTSUPP))),
    Line::text("devices/virtual/net/*/phys_switch_id", |_, _| Err(Error(EOPNOTSUPP))),
    Line::fixed("devices/virtual/net/*/proto_down", "0\n").with(0o644),
    folder("devices/virtual/net/*/queues"),
    folder("devices/virtual/net/*/queues/rx-0"),
    folder("devices/virtual/net/*/queues/tx-0"),
    Line::text("devices/virtual/net/*/speed", |about, text| only_for_networks(about, "10000", text)),
    folder("devices/virtual/net/*/statistics"),
    Line::fixed("devices/virtual/net/*/statistics/collisions", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/multicast", "0\n"),
    Line::text("devices/virtual/net/*/statistics/rx_bytes", |about, text| {
        put!(text, "{}\n", total(about.container.stack(), about.number).received.bytes);
        Ok(())
    }),
    Line::fixed("devices/virtual/net/*/statistics/rx_compressed", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/rx_crc_errors", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/rx_dropped", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/rx_errors", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/rx_fifo_errors", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/rx_frame_errors", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/rx_length_errors", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/rx_missed_errors", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/rx_nohandler", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/rx_over_errors", "0\n"),
    Line::text("devices/virtual/net/*/statistics/rx_packets", |about, text| {
        put!(text, "{}\n", total(about.container.stack(), about.number).received.packets);
        Ok(())
    }),
    Line::fixed("devices/virtual/net/*/statistics/tx_aborted_errors", "0\n"),
    Line::text("devices/virtual/net/*/statistics/tx_bytes", |about, text| {
        put!(text, "{}\n", total(about.container.stack(), about.number).sent.bytes);
        Ok(())
    }),
    Line::fixed("devices/virtual/net/*/statistics/tx_carrier_errors", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/tx_compressed", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/tx_dropped", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/tx_errors", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/tx_fifo_errors", "0\n"),
    Line::fixed("devices/virtual/net/*/statistics/tx_heartbeat_errors", "0\n"),
    Line::text("devices/virtual/net/*/statistics/tx_packets", |about, text| {
        put!(text, "{}\n", total(about.container.stack(), about.number).sent.packets);
        Ok(())
    }),
    Line::fixed("devices/virtual/net/*/statistics/tx_window_errors", "0\n"),
    Line::symlink("devices/virtual/net/*/subsystem", "../../../../class/net"),
    Line::fixed("devices/virtual/net/*/testing", "0\n"),
    Line::text("devices/virtual/net/*/tx_queue_len", |about, text| by_kind(about, "1000", "0", text))
        .with(0o644),
    Line::text("devices/virtual/net/*/type", |about, text| {
        put!(text, "{}\n", link(about)?.kind);
        Ok(())
    }),
    Line::text("devices/virtual/net/*/uevent", |about, text| {
        text.add(b"INTERFACE=");
        text.add(link(about)?.name());
        put!(text, "\nIFINDEX={}\n", about.number);
        Ok(())
    })
    .with(0o644),
    folder("firmware"),
    folder("fs"),
    Line::directory("fs/bpf"),
    folder("fs/cgroup"),
    Line::directory("fs/pstore"),
    folder("hypervisor"),
    folder("kernel"),
    Line::fixed("kernel/address_bits", "64\n"),
    Line::directory("kernel/config"),
    Line::fixed("kernel/cpu_byteorder", "little\n"),
    Line::directory("kernel/debug"),
    Line::fixed("kernel/fscaps", "1\n"),
    folder("kernel/mm"),
    folder("kernel/mm/hugepages"),
    folder("kernel/mm/hugepages/hugepages-2048kB"),
    Line::fixed("kernel/mm/hugepages/hugepages-2048kB/free_hugepages", "0\n"),
    Line::kept("kernel/mm/hugepages/hugepages-2048kB/nr_hugepages", "0\n"),
    Line::kept("kernel/mm/hugepages/hugepages-2048kB/nr_overcommit_hugepages", "0\n"),
    Line::fixed("kernel/mm/hugepages/hugepages-2048kB/resv_hugepages", "0\n"),
    Line::fixed("kernel/mm/hugepages/hugepages-2048kB/surplus_hugepages", "0\n"),
    folder("kernel/mm/ksm"),
    Line::kept("kernel/mm/ksm/run", "0\n"),
    folder("kernel/mm/transparent_hugepage"),
    Line::fixed("kernel/mm/transparent_hugepage/defrag", "always defer defer+madvise [madvise] never\n")
        .with(0o644),
    Line::fixed("kernel/mm/transparent_hugepage/enabled", "always [madvise] never\n").with(0o644),
    Line::fixed("kernel/mm/transparent_hugepage/hpage_pmd_size", "2097152\n"),
    folder("kernel/mm/transparent_hugepage/khugepaged"),
    Line::kept("kernel/mm/transparent_hugepage/khugepaged/defrag", "1\n"),
    Line::kept("kernel/mm/transparent_hugepage/khugepaged/max_ptes_none", "511\n"),
    Line::kept("kernel/mm/transparent_hugepage/khugepaged/pages_to_scan", "4096\n"),
    Line::fixed(
        "kernel/mm/transparent_hugepage/shmem_enabled",
        "always within_size advise [never] deny force\n",
    )
    .with(0o644),
    Line::kept("kernel/mm/transparent_hugepage/use_zero_page", "1\n"),
    Line::directory("kernel/security"),
    Line::directory("kernel/tracing"),
    folder("module"),
    folder("power"),
];
const _: () = assert!(is_valid(LINES));

const NOT_AFFECTED: &str = "Not affected\n";
const SANITIZED: &str = "Mitigation: __user pointer sanitization\n";
const NODE_STATISTICS: &str =
    "numa_hit 0\nnuma_miss 0\nnuma_foreign 0\ninterleave_hit 0\nlocal_node 0\nother_node 0\n";

fn exists(_about: &About) -> bool {
    true
}

/// Files say that they are a page long, whatever is in them.
fn describe(_about: &About, _line: &Line, attributes: &mut Attributes) -> Result<()> {
    if attributes.kind == Kind::File {
        attributes.size = 4096;
    }
    Ok(())
}

// --- Processors -------------------------------------------------------------------------

struct Processors;

impl Numbers for Processors {
    fn parse(&self, _about: &About, name: &[u8]) -> Option<u32> {
        parse_number(name.strip_prefix(b"cpu")?)
    }

    fn next(&self, _about: &About, from: u32) -> Option<u32> {
        (from < PROCESSORS as u32).then_some(from)
    }

    fn write_name(&self, _about: &About, number: u32, text: &mut Text) {
        put!(text, "cpu{number}");
    }
}

fn own_number(about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{}\n", about.number);
    Ok(())
}

fn own_mask(about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{:x}\n", 1u64 << about.number);
    Ok(())
}

fn all_numbers(_about: &About, text: &mut Text) -> Result<()> {
    put!(text, "0-{}\n", PROCESSORS - 1);
    Ok(())
}

fn all_masks(_about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{:x}\n", (1u64 << PROCESSORS) - 1);
    Ok(())
}

fn clock_source() -> &'static str {
    if machine::is_for_x86() { "tsc" } else { "arch_sys_counter" }
}

// --- Interfaces -------------------------------------------------------------------------

/// The interfaces by their index: 1 is loopback, and 2 is the first network.
struct Links;

impl Numbers for Links {
    fn parse(&self, about: &About, name: &[u8]) -> Option<u32> {
        let mut found = None;
        let _ = each_link(about.container.stack(), |index, link, _| {
            if link.name() == name {
                found = Some(index);
            }
            Ok(())
        });
        found
    }

    fn next(&self, about: &About, from: u32) -> Option<u32> {
        let mut found = None;
        let _ = each_link(about.container.stack(), |index, _, _| {
            if index >= from {
                found = Some(found.map_or(index, |found: u32| found.min(index)));
            }
            Ok(())
        });
        found
    }

    fn write_name(&self, about: &About, number: u32, text: &mut Text) {
        if let Ok(link) = link(&About { number, ..*about }) {
            text.add(link.name());
        }
    }
}

/// The interface that a file is about.
fn link(about: &About) -> Result<Description> {
    let mut found = Err(Error(ENOENT));
    each_link(about.container.stack(), |index, _, interface| {
        if index == about.number {
            found = Ok(Description::of(interface));
        }
        Ok(())
    })?;
    found
}

fn add_address(address: [u8; 6], text: &mut Text) {
    for (index, byte) in address.iter().enumerate() {
        put!(text, "{}{byte:02x}", if index == 0 { "" } else { ":" });
    }
    text.add(b"\n");
}

fn index(about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{}\n", about.number);
    Ok(())
}

/// One text for loopback, and one for all others.
fn by_kind(about: &About, loopback: &str, network: &str, text: &mut Text) -> Result<()> {
    put!(text, "{}\n", if about.number == LOOPBACK { loopback } else { network });
    Ok(())
}

fn only_for_networks(about: &About, network: &str, text: &mut Text) -> Result<()> {
    if about.number == LOOPBACK {
        return Err(Error(EINVAL));
    }
    by_kind(about, "", network, text)
}
