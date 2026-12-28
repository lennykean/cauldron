//! `/proc/sys`: the settings of the kernel. The values are those of a container in Docker.
//!
//! Hardly any of them has an effect here. Programs read them to choose their own settings,
//! and `docker run --sysctl` writes them before Docker makes them read-only. What is written
//! stays for the container.

use super::*;
use crate::aio;
use crate::container::Name;
use crate::gossamer::interfaces;
use crate::host;
use crate::linux::system::{RELEASE, VERSION};
use crate::sync::Lock;

fn refuse_change(_about: &About, _new: &[u8]) -> Result<()> {
    Err(Error(EPERM))
}

/// For settings that only make the kernel do something, such as `vm/drop_caches`.
fn ignore_change(_about: &About, _new: &[u8]) -> Result<()> {
    Ok(())
}

fn fail(_about: &About, _text: &mut Text) -> Result<()> {
    Err(Error(EIO))
}

fn add_line(line: &[u8], text: &mut Text) -> Result<()> {
    text.add(line);
    text.put_str("\n")
}

// --- What the kernel is -----------------------------------------------------------------

fn architecture(_about: &About, text: &mut Text) -> Result<()> {
    text.put_str(if machine::is_for_x86() { "x86_64\n" } else { "aarch64\n" })
}

fn release(_about: &About, text: &mut Text) -> Result<()> {
    add_line(RELEASE, text)
}

fn version(_about: &About, text: &mut Text) -> Result<()> {
    add_line(VERSION, text)
}

fn host_name(about: &About, text: &mut Text) -> Result<()> {
    let name = about.container.names.lock().host;
    add_line(name.bytes(), text)
}

fn set_host_name(about: &About, new: &[u8]) -> Result<()> {
    about.container.names.lock().host = Name::new(new.trim_ascii())?;
    Ok(())
}

fn domain_name(about: &About, text: &mut Text) -> Result<()> {
    let name = about.container.names.lock().domain;
    add_line(if name.bytes().is_empty() { b"(none)" } else { name.bytes() }, text)
}

fn set_domain_name(about: &About, new: &[u8]) -> Result<()> {
    about.container.names.lock().domain = Name::new(new.trim_ascii())?;
    Ok(())
}

fn last_process(about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{}\n", about.container.last_pid.get());
    Ok(())
}

fn terminals(about: &About, text: &mut Text) -> Result<()> {
    let mut count = 0;
    about.container.terminals.for_each(|_| count += 1);
    put!(text, "{count}\n");
    Ok(())
}

// --- Random numbers ---------------------------------------------------------------------

/// Writes 16 bytes as a UUID of version 4.
fn add_id(mut id: [u8; 16], text: &mut Text) {
    id[6] = id[6] & 0x0f | 0x40;
    id[8] = id[8] & 0x3f | 0x80;
    for (index, byte) in id.iter().enumerate() {
        put!(text, "{}{byte:02x}", if [4, 6, 8, 10].contains(&index) { "-" } else { "" });
    }
    text.add(b"\n");
}

/// Another one each time.
fn random_id(_about: &About, text: &mut Text) -> Result<()> {
    let mut id = [0; 16];
    host::random(&mut id);
    add_id(id, text);
    Ok(())
}

/// The same as long as the machine exists.
fn boot_id(_about: &About, text: &mut Text) -> Result<()> {
    static ID: Lock<Option<[u8; 16]>> = Lock::new(None);
    let mut random = [0; 16];
    host::random(&mut random);
    add_id(*ID.lock().get_or_insert(random), text);
    Ok(())
}

// --- Interfaces -------------------------------------------------------------------------

/// The directories in `net/ipv4/conf`. `all` counts for every interface, and `default` for new
/// ones.
struct Interfaces;

const ALL: u32 = 0;
const DEFAULT: u32 = 1;
const LOOPBACK: u32 = 2;
/// `eth0`. The others follow.
const FIRST: u32 = 3;

/// The first `eth` with this number or a higher one.
fn next_interface(about: &About, from: u32) -> Option<u32> {
    let mut found = None;
    let _ = interfaces::each(about.container.stack(), |interface| {
        if interface.number >= from && found.is_none() {
            found = Some(interface.number);
        }
        Ok(())
    });
    found
}

impl Numbers for Interfaces {
    fn parse(&self, _about: &About, name: &[u8]) -> Option<u32> {
        match name {
            b"all" => Some(ALL),
            b"default" => Some(DEFAULT),
            b"lo" => Some(LOOPBACK),
            _ => Some(FIRST + parse_number(name.strip_prefix(b"eth")?)?),
        }
    }

    fn next(&self, about: &About, from: u32) -> Option<u32> {
        if from < FIRST {
            Some(from)
        } else {
            next_interface(about, from - FIRST).map(|number| FIRST + number)
        }
    }

    fn write_name(&self, _about: &About, number: u32, text: &mut Text) {
        match number {
            ALL => text.add(b"all"),
            DEFAULT => text.add(b"default"),
            LOOPBACK => text.add(b"lo"),
            _ => put!(text, "eth{}", number - FIRST),
        }
    }
}

/// The directories in `net/ipv4/neigh`: only for interfaces that have neighbours.
struct Networks;

impl Numbers for Networks {
    fn parse(&self, _about: &About, name: &[u8]) -> Option<u32> {
        parse_number(name.strip_prefix(b"eth")?)
    }

    fn next(&self, about: &About, from: u32) -> Option<u32> {
        next_interface(about, from)
    }

    fn write_name(&self, _about: &About, number: u32, text: &mut Text) {
        put!(text, "eth{number}");
    }
}

/// A value for `all`, one for `default`, one for loopback and one for the others.
fn by_interface<const A: i32, const D: i32, const L: i32, const E: i32>(
    about: &About,
    text: &mut Text,
) -> Result<()> {
    put!(text, "{}\n", [A, D, L, E][about.number.min(FIRST) as usize]);
    Ok(())
}

fn promised_requests(_about: &About, text: &mut Text) -> Result<()> {
    put!(text, "{}\n", aio::promised());
    Ok(())
}

// --- The table --------------------------------------------------------------------------

pub const LINES: &[Line] = &[
    Line::directory(""),
    Line::directory("abi"),
    Line::kept("abi/cp15_barrier", "1\n"),
    Line::kept("abi/swp", "0\n"),
    Line::kept("abi/tagged_addr_disabled", "0\n"),
    Line::directory("debug"),
    Line::kept("debug/exception-trace", "0\n"),
    Line::directory("dev"),
    Line::directory("dev/tty"),
    Line::kept("dev/tty/ldisc_autoload", "1\n"),
    Line::kept("dev/tty/legacy_tiocsti", "0\n"),
    Line::directory("fs"),
    Line::kept("fs/aio-max-nr", "65536\n"),
    Line::text("fs/aio-nr", promised_requests),
    Line::directory("fs/binfmt_misc"),
    Line::fixed("fs/dentry-state", "8192\t4096\t45\t0\t0\t0\n"),
    Line::kept("fs/dir-notify-enable", "1\n"),
    Line::directory("fs/epoll"),
    Line::kept("fs/epoll/max_user_watches", "1000000\n"),
    Line::directory("fs/fanotify"),
    Line::kept("fs/fanotify/max_queued_events", "16384\n"),
    Line::kept("fs/fanotify/max_user_groups", "128\n"),
    Line::kept("fs/fanotify/max_user_marks", "82218\n"),
    Line::kept("fs/file-max", "9223372036854775807\n"),
    Line::fixed("fs/file-nr", "1024\t0\t9223372036854775807\n"),
    Line::fixed("fs/inode-nr", "8192\t0\n"),
    Line::fixed("fs/inode-state", "8192\t0\t0\t0\t0\t0\t0\n"),
    Line::directory("fs/inotify"),
    Line::kept("fs/inotify/max_queued_events", "16384\n"),
    Line::kept("fs/inotify/max_user_instances", "128\n"),
    Line::kept("fs/inotify/max_user_watches", "1048576\n"),
    Line::kept("fs/lease-break-time", "45\n"),
    Line::kept("fs/leases-enable", "1\n"),
    Line::kept("fs/mount-max", "100000\n"),
    Line::directory("fs/mqueue"),
    Line::kept("fs/mqueue/msg_default", "10\n"),
    Line::kept("fs/mqueue/msg_max", "10\n"),
    Line::kept("fs/mqueue/msgsize_default", "8192\n"),
    Line::kept("fs/mqueue/msgsize_max", "8192\n"),
    Line::kept("fs/mqueue/queues_max", "256\n"),
    Line::kept("fs/nr_open", "1048576\n"),
    Line::kept("fs/overflowgid", "65534\n"),
    Line::kept("fs/overflowuid", "65534\n"),
    Line::kept("fs/pipe-max-size", "1048576\n"),
    Line::kept("fs/pipe-user-pages-hard", "0\n"),
    Line::kept("fs/pipe-user-pages-soft", "0\n"),
    Line::kept("fs/protected_fifos", "1\n"),
    Line::kept("fs/protected_hardlinks", "1\n"),
    Line::kept("fs/protected_regular", "2\n"),
    Line::kept("fs/protected_symlinks", "1\n"),
    Line::directory("fs/quota"),
    Line::fixed("fs/quota/allocated_dquots", "0\n"),
    Line::fixed("fs/quota/cache_hits", "0\n"),
    Line::fixed("fs/quota/drops", "0\n"),
    Line::fixed("fs/quota/free_dquots", "0\n"),
    Line::fixed("fs/quota/lookups", "0\n"),
    Line::fixed("fs/quota/reads", "0\n"),
    Line::fixed("fs/quota/syncs", "0\n"),
    Line::fixed("fs/quota/writes", "0\n"),
    Line::kept("fs/suid_dumpable", "0\n"),
    Line::directory("fs/verity"),
    Line::kept("fs/verity/require_signatures", "0\n"),
    Line::directory("kernel"),
    Line::kept("kernel/acct", "4\t2\t30\n"),
    Line::text("kernel/arch", architecture),
    Line::kept("kernel/auto_msgmni", "0\n"),
    Line::kept("kernel/bpf_stats_enabled", "0\n"),
    Line::fixed("kernel/cad_pid", "0\n").with(0o600),
    Line::fixed("kernel/cap_last_cap", "40\n"),
    Line::kept("kernel/core_pattern", "core\n"),
    Line::kept("kernel/core_pipe_limit", "0\n"),
    Line::kept("kernel/core_uses_pid", "0\n"),
    Line::kept("kernel/ctrl-alt-del", "0\n"),
    Line::kept("kernel/dmesg_restrict", "1\n"),
    Line::new("kernel/domainname", 0o644, Content::Setting(domain_name, set_domain_name)),
    Line::kept("kernel/ftrace_dump_on_oops", "0\n"),
    Line::kept("kernel/ftrace_enabled", "1\n"),
    Line::kept("kernel/hardlockup_all_cpu_backtrace", "0\n"),
    Line::kept("kernel/hardlockup_panic", "0\n"),
    Line::new("kernel/hostname", 0o644, Content::Setting(host_name, set_host_name)),
    Line::kept("kernel/hotplug", "\n"),
    Line::kept("kernel/hung_task_all_cpu_backtrace", "0\n"),
    Line::kept("kernel/hung_task_check_count", "4194304\n"),
    Line::kept("kernel/hung_task_check_interval_secs", "0\n"),
    Line::kept("kernel/hung_task_panic", "0\n"),
    Line::kept("kernel/hung_task_timeout_secs", "120\n"),
    Line::kept("kernel/hung_task_warnings", "10\n"),
    Line::kept("kernel/io_uring_disabled", "0\n"),
    Line::kept("kernel/io_uring_group", "-1\n"),
    Line::directory("kernel/keys"),
    Line::kept("kernel/keys/gc_delay", "300\n"),
    Line::kept("kernel/keys/maxbytes", "20000\n"),
    Line::kept("kernel/keys/maxkeys", "200\n"),
    Line::kept("kernel/keys/persistent_keyring_expiry", "259200\n"),
    Line::kept("kernel/keys/root_maxbytes", "25000000\n"),
    Line::kept("kernel/keys/root_maxkeys", "1000000\n"),
    Line::kept("kernel/kptr_restrict", "1\n"),
    Line::kept("kernel/latencytop", "0\n"),
    Line::kept("kernel/max_lock_depth", "1024\n"),
    Line::kept("kernel/max_rcu_stall_to_panic", "0\n"),
    Line::kept("kernel/modprobe", "/sbin/modprobe\n"),
    Line::kept("kernel/modules_disabled", "0\n"),
    Line::fixed("kernel/msg_next_id", "-1\n"),
    Line::kept("kernel/msgmax", "8192\n"),
    Line::kept("kernel/msgmnb", "16384\n"),
    Line::kept("kernel/msgmni", "32000\n"),
    Line::fixed("kernel/ngroups_max", "65536\n"),
    Line::fixed("kernel/nmi_watchdog", "0\n"),
    Line::new("kernel/ns_last_pid", 0o666, Content::Setting(last_process, refuse_change)),
    Line::kept("kernel/numa_balancing", "0\n"),
    Line::kept("kernel/numa_balancing_promote_rate_limit_MBps", "65536\n"),
    Line::kept("kernel/oops_all_cpu_backtrace", "0\n"),
    Line::kept("kernel/oops_limit", "10000\n"),
    Line::text("kernel/osrelease", release),
    Line::fixed("kernel/ostype", "Linux\n"),
    Line::kept("kernel/overflowgid", "65534\n"),
    Line::kept("kernel/overflowuid", "65534\n"),
    Line::kept("kernel/panic", "0\n"),
    Line::kept("kernel/panic_on_oops", "0\n"),
    Line::kept("kernel/panic_on_rcu_stall", "0\n"),
    Line::kept("kernel/panic_on_warn", "0\n"),
    Line::kept("kernel/panic_print", "0\n"),
    Line::kept("kernel/perf_cpu_time_max_percent", "25\n"),
    Line::kept("kernel/perf_event_max_contexts_per_stack", "8\n"),
    Line::kept("kernel/perf_event_max_sample_rate", "100000\n"),
    Line::kept("kernel/perf_event_max_stack", "127\n"),
    Line::kept("kernel/perf_event_mlock_kb", "516\n"),
    Line::kept("kernel/perf_event_paranoid", "4\n"),
    Line::kept("kernel/pid_max", "32768\n"),
    Line::kept("kernel/poweroff_cmd", "/sbin/poweroff\n"),
    Line::kept("kernel/print-fatal-signals", "0\n"),
    Line::kept("kernel/printk", "15\t4\t1\t7\n"),
    Line::kept("kernel/printk_delay", "0\n"),
    Line::kept("kernel/printk_devkmsg", "on\n"),
    Line::kept("kernel/printk_ratelimit", "5\n"),
    Line::kept("kernel/printk_ratelimit_burst", "10\n"),
    Line::directory("kernel/pty"),
    Line::kept("kernel/pty/max", "4096\n"),
    Line::text("kernel/pty/nr", terminals),
    Line::kept("kernel/pty/reserve", "1024\n"),
    Line::directory("kernel/random"),
    Line::text("kernel/random/boot_id", boot_id),
    Line::fixed("kernel/random/entropy_avail", "256\n"),
    Line::fixed("kernel/random/poolsize", "256\n"),
    Line::kept("kernel/random/urandom_min_reseed_secs", "60\n"),
    Line::text("kernel/random/uuid", random_id),
    Line::kept("kernel/random/write_wakeup_threshold", "256\n"),
    Line::kept("kernel/randomize_va_space", "2\n"),
    Line::kept("kernel/real-root-dev", "0\n"),
    Line::kept("kernel/sched_autogroup_enabled", "1\n"),
    Line::kept("kernel/sched_cfs_bandwidth_slice_us", "5000\n"),
    Line::kept("kernel/sched_deadline_period_max_us", "4194304\n"),
    Line::kept("kernel/sched_deadline_period_min_us", "100\n"),
    Line::kept("kernel/sched_energy_aware", ""),
    Line::kept("kernel/sched_rr_timeslice_ms", "100\n"),
    Line::kept("kernel/sched_rt_period_us", "1000000\n"),
    Line::kept("kernel/sched_rt_runtime_us", "950000\n"),
    Line::kept("kernel/sched_schedstats", "0\n"),
    Line::kept("kernel/sched_util_clamp_max", "1024\n"),
    Line::kept("kernel/sched_util_clamp_min", "1024\n"),
    Line::kept("kernel/sched_util_clamp_min_rt_default", "1024\n"),
    Line::directory("kernel/seccomp"),
    Line::fixed(
        "kernel/seccomp/actions_avail",
        "kill_process kill_thread trap errno user_notif trace log allow\n",
    ),
    Line::kept("kernel/seccomp/actions_logged", "kill_process kill_thread trap errno user_notif trace log\n"),
    Line::kept("kernel/sem", "32000\t1024000000\t500\t32000\n"),
    Line::fixed("kernel/sem_next_id", "-1\n"),
    Line::fixed("kernel/shm_next_id", "-1\n"),
    Line::kept("kernel/shm_rmid_forced", "0\n"),
    Line::kept("kernel/shmall", "18446744073692774399\n"),
    Line::kept("kernel/shmmax", "18446744073692774399\n"),
    Line::kept("kernel/shmmni", "4096\n"),
    Line::kept("kernel/soft_watchdog", "1\n"),
    Line::kept("kernel/softlockup_all_cpu_backtrace", "0\n"),
    Line::kept("kernel/softlockup_panic", "0\n"),
    Line::kept("kernel/stack_tracer_enabled", "0\n"),
    Line::kept("kernel/sysctl_writes_strict", "1\n"),
    Line::kept("kernel/sysrq", "176\n"),
    Line::kept("kernel/tainted", "0\n"),
    Line::kept("kernel/task_delayacct", "0\n"),
    Line::kept("kernel/threads-max", "79033\n"),
    Line::kept("kernel/timer_migration", "1\n"),
    Line::kept("kernel/traceoff_on_warning", "0\n"),
    Line::kept("kernel/tracepoint_printk", "0\n"),
    Line::kept("kernel/unprivileged_bpf_disabled", "2\n"),
    Line::kept("kernel/unprivileged_userns_clone", "1\n"),
    Line::kept("kernel/user_events_max", "32768\n"),
    Line::directory("kernel/usermodehelper"),
    Line::fixed("kernel/usermodehelper/bset", "4294967295\t511\n").with(0o600),
    Line::fixed("kernel/usermodehelper/inheritable", "4294967295\t511\n").with(0o600),
    Line::text("kernel/version", version),
    Line::kept("kernel/warn_limit", "0\n"),
    Line::kept("kernel/watchdog", "1\n"),
    Line::kept("kernel/watchdog_cpumask", "0-3\n"),
    Line::kept("kernel/watchdog_thresh", "10\n"),
    Line::directory("kernel/yama"),
    // Debuggers can attach to programs that they have not started. Most PCs only allow that for an
    // administrator, but whoever works in a container is alone there.
    Line::kept("kernel/yama/ptrace_scope", "0\n"),
    Line::directory("net"),
    Line::directory("net/core"),
    Line::kept("net/core/optmem_max", "131072\n"),
    Line::kept("net/core/rps_default_mask", "00\n"),
    Line::kept("net/core/somaxconn", "4096\n"),
    Line::kept("net/core/txrehash", "1\n"),
    Line::kept("net/core/xfrm_acq_expires", "30\n"),
    Line::kept("net/core/xfrm_aevent_etime", "10\n"),
    Line::kept("net/core/xfrm_aevent_rseqth", "2\n"),
    Line::kept("net/core/xfrm_larval_drop", "1\n"),
    Line::directory("net/ipv4"),
    Line::new("net/ipv4/conf", 0o555, Content::Numbered(&Interfaces)),
    Line::directory("net/ipv4/conf/*"),
    Line::kept("net/ipv4/conf/*/accept_local", "0\n"),
    Line::kept_text("net/ipv4/conf/*/accept_redirects", by_interface::<0, 1, 1, 1>),
    Line::kept_text("net/ipv4/conf/*/accept_source_route", by_interface::<0, 1, 1, 1>),
    Line::kept("net/ipv4/conf/*/arp_accept", "0\n"),
    Line::kept("net/ipv4/conf/*/arp_announce", "0\n"),
    Line::kept("net/ipv4/conf/*/arp_evict_nocarrier", "1\n"),
    Line::kept("net/ipv4/conf/*/arp_filter", "0\n"),
    Line::kept("net/ipv4/conf/*/arp_ignore", "0\n"),
    Line::kept("net/ipv4/conf/*/arp_notify", "0\n"),
    Line::kept("net/ipv4/conf/*/bc_forwarding", "0\n"),
    Line::kept("net/ipv4/conf/*/bootp_relay", "0\n"),
    Line::kept_text("net/ipv4/conf/*/disable_policy", by_interface::<0, 0, 1, 0>),
    Line::kept_text("net/ipv4/conf/*/disable_xfrm", by_interface::<0, 0, 1, 0>),
    Line::kept("net/ipv4/conf/*/drop_gratuitous_arp", "0\n"),
    Line::kept("net/ipv4/conf/*/drop_unicast_in_l2_multicast", "0\n"),
    Line::kept("net/ipv4/conf/*/force_igmp_version", "0\n"),
    Line::kept("net/ipv4/conf/*/forwarding", "1\n"),
    Line::kept("net/ipv4/conf/*/igmpv2_unsolicited_report_interval", "10000\n"),
    Line::kept("net/ipv4/conf/*/igmpv3_unsolicited_report_interval", "1000\n"),
    Line::kept("net/ipv4/conf/*/ignore_routes_with_linkdown", "0\n"),
    Line::kept("net/ipv4/conf/*/log_martians", "0\n"),
    Line::fixed("net/ipv4/conf/*/mc_forwarding", "0\n"),
    Line::kept("net/ipv4/conf/*/medium_id", "0\n"),
    Line::kept("net/ipv4/conf/*/promote_secondaries", "0\n"),
    Line::kept("net/ipv4/conf/*/proxy_arp", "0\n"),
    Line::kept("net/ipv4/conf/*/proxy_arp_pvlan", "0\n"),
    Line::kept("net/ipv4/conf/*/route_localnet", "0\n"),
    Line::kept("net/ipv4/conf/*/rp_filter", "2\n"),
    Line::kept("net/ipv4/conf/*/secure_redirects", "1\n"),
    Line::kept("net/ipv4/conf/*/send_redirects", "1\n"),
    Line::kept("net/ipv4/conf/*/shared_media", "1\n"),
    Line::kept("net/ipv4/conf/*/src_valid_mark", "0\n"),
    Line::kept("net/ipv4/conf/*/tag", "0\n"),
    Line::kept("net/ipv4/fib_multipath_hash_fields", "7\n"),
    Line::kept("net/ipv4/fib_multipath_hash_policy", "0\n"),
    Line::kept("net/ipv4/fib_multipath_use_neigh", "0\n"),
    Line::kept("net/ipv4/fib_notify_on_flag_change", "0\n"),
    Line::kept("net/ipv4/fwmark_reflect", "0\n"),
    Line::kept("net/ipv4/icmp_echo_enable_probe", "0\n"),
    Line::kept("net/ipv4/icmp_echo_ignore_all", "0\n"),
    Line::kept("net/ipv4/icmp_echo_ignore_broadcasts", "1\n"),
    Line::kept("net/ipv4/icmp_errors_use_inbound_ifaddr", "0\n"),
    Line::kept("net/ipv4/icmp_ignore_bogus_error_responses", "1\n"),
    Line::kept("net/ipv4/icmp_ratelimit", "1000\n"),
    Line::kept("net/ipv4/icmp_ratemask", "6168\n"),
    Line::kept("net/ipv4/igmp_link_local_mcast_reports", "1\n"),
    Line::kept("net/ipv4/igmp_max_memberships", "20\n"),
    Line::kept("net/ipv4/igmp_max_msf", "10\n"),
    Line::kept("net/ipv4/igmp_qrv", "2\n"),
    Line::kept("net/ipv4/ip_autobind_reuse", "0\n"),
    Line::kept("net/ipv4/ip_default_ttl", "64\n"),
    Line::kept("net/ipv4/ip_dynaddr", "0\n"),
    Line::kept("net/ipv4/ip_early_demux", "1\n"),
    Line::kept("net/ipv4/ip_forward", "1\n"),
    Line::kept("net/ipv4/ip_forward_update_priority", "1\n"),
    Line::kept("net/ipv4/ip_forward_use_pmtu", "0\n"),
    Line::kept("net/ipv4/ip_local_port_range", "32768\t60999\n"),
    Line::kept("net/ipv4/ip_local_reserved_ports", "\n"),
    Line::kept("net/ipv4/ip_no_pmtu_disc", "0\n"),
    Line::kept("net/ipv4/ip_nonlocal_bind", "0\n"),
    Line::kept("net/ipv4/ip_unprivileged_port_start", "0\n"),
    Line::kept("net/ipv4/ipfrag_high_thresh", "4194304\n"),
    Line::kept("net/ipv4/ipfrag_low_thresh", "3145728\n"),
    Line::kept("net/ipv4/ipfrag_max_dist", "64\n"),
    Line::kept("net/ipv4/ipfrag_time", "30\n"),
    Line::new("net/ipv4/neigh", 0o555, Content::Numbered(&Networks)),
    Line::directory("net/ipv4/neigh/*"),
    Line::kept("net/ipv4/neigh/*/anycast_delay", "100\n"),
    Line::kept("net/ipv4/neigh/*/app_solicit", "0\n"),
    Line::kept("net/ipv4/neigh/*/base_reachable_time", "30\n"),
    Line::kept("net/ipv4/neigh/*/base_reachable_time_ms", "30000\n"),
    Line::kept("net/ipv4/neigh/*/delay_first_probe_time", "5\n"),
    Line::kept("net/ipv4/neigh/*/gc_stale_time", "60\n"),
    Line::kept("net/ipv4/neigh/*/interval_probe_time_ms", "5000\n"),
    Line::kept("net/ipv4/neigh/*/locktime", "100\n"),
    Line::kept("net/ipv4/neigh/*/mcast_resolicit", "0\n"),
    Line::kept("net/ipv4/neigh/*/mcast_solicit", "3\n"),
    Line::kept("net/ipv4/neigh/*/proxy_delay", "80\n"),
    Line::kept("net/ipv4/neigh/*/proxy_qlen", "64\n"),
    Line::kept("net/ipv4/neigh/*/retrans_time", "100\n"),
    Line::kept("net/ipv4/neigh/*/retrans_time_ms", "1000\n"),
    Line::kept("net/ipv4/neigh/*/ucast_solicit", "3\n"),
    Line::kept("net/ipv4/neigh/*/unres_qlen", "101\n"),
    Line::kept("net/ipv4/neigh/*/unres_qlen_bytes", "212992\n"),
    Line::kept("net/ipv4/nexthop_compat_mode", "1\n"),
    Line::kept("net/ipv4/ping_group_range", "0\t2147483647\n"),
    Line::kept("net/ipv4/raw_l3mdev_accept", "1\n"),
    Line::directory("net/ipv4/route"),
    Line::new("net/ipv4/route/flush", 0o200, Content::Setting(refuse, ignore_change)),
    Line::kept("net/ipv4/route/min_adv_mss", "256\n"),
    Line::kept("net/ipv4/route/min_pmtu", "552\n"),
    Line::kept("net/ipv4/route/mtu_expires", "600\n"),
    Line::kept("net/ipv4/tcp_abort_on_overflow", "0\n"),
    Line::kept("net/ipv4/tcp_adv_win_scale", "1\n"),
    Line::fixed("net/ipv4/tcp_allowed_congestion_control", "reno cubic\n"),
    Line::kept("net/ipv4/tcp_app_win", "31\n"),
    Line::kept("net/ipv4/tcp_autocorking", "1\n"),
    Line::fixed("net/ipv4/tcp_available_congestion_control", "reno cubic\n"),
    Line::kept("net/ipv4/tcp_backlog_ack_defer", "1\n"),
    Line::kept("net/ipv4/tcp_base_mss", "1024\n"),
    Line::kept("net/ipv4/tcp_challenge_ack_limit", "2147483647\n"),
    Line::kept("net/ipv4/tcp_child_ehash_entries", "0\n"),
    Line::kept("net/ipv4/tcp_comp_sack_delay_ns", "1000000\n"),
    Line::kept("net/ipv4/tcp_comp_sack_nr", "44\n"),
    Line::kept("net/ipv4/tcp_comp_sack_slack_ns", "100000\n"),
    Line::kept("net/ipv4/tcp_congestion_control", "cubic\n"),
    Line::kept("net/ipv4/tcp_dsack", "1\n"),
    Line::kept("net/ipv4/tcp_early_demux", "1\n"),
    Line::kept("net/ipv4/tcp_early_retrans", "3\n"),
    Line::kept("net/ipv4/tcp_ecn", "2\n"),
    Line::kept("net/ipv4/tcp_ecn_fallback", "1\n"),
    Line::fixed("net/ipv4/tcp_ehash_entries", "-131072\n"),
    Line::kept("net/ipv4/tcp_fack", "0\n"),
    Line::kept("net/ipv4/tcp_fastopen", "1\n"),
    Line::kept("net/ipv4/tcp_fastopen_blackhole_timeout_sec", "0\n"),
    Line::fixed("net/ipv4/tcp_fastopen_key", "00000000-00000000-00000000-00000000\n").with(0o600),
    Line::kept("net/ipv4/tcp_fin_timeout", "60\n"),
    Line::kept("net/ipv4/tcp_frto", "2\n"),
    Line::kept("net/ipv4/tcp_fwmark_accept", "0\n"),
    Line::kept("net/ipv4/tcp_invalid_ratelimit", "500\n"),
    Line::kept("net/ipv4/tcp_keepalive_intvl", "75\n"),
    Line::kept("net/ipv4/tcp_keepalive_probes", "9\n"),
    Line::kept("net/ipv4/tcp_keepalive_time", "7200\n"),
    Line::kept("net/ipv4/tcp_l3mdev_accept", "0\n"),
    Line::kept("net/ipv4/tcp_limit_output_bytes", "1048576\n"),
    Line::kept("net/ipv4/tcp_max_reordering", "300\n"),
    Line::kept("net/ipv4/tcp_max_syn_backlog", "1024\n"),
    Line::kept("net/ipv4/tcp_max_tw_buckets", "65536\n"),
    Line::kept("net/ipv4/tcp_migrate_req", "0\n"),
    Line::kept("net/ipv4/tcp_min_rtt_wlen", "300\n"),
    Line::kept("net/ipv4/tcp_min_snd_mss", "48\n"),
    Line::kept("net/ipv4/tcp_min_tso_segs", "2\n"),
    Line::kept("net/ipv4/tcp_moderate_rcvbuf", "1\n"),
    Line::kept("net/ipv4/tcp_mtu_probe_floor", "48\n"),
    Line::kept("net/ipv4/tcp_mtu_probing", "0\n"),
    Line::kept("net/ipv4/tcp_no_metrics_save", "0\n"),
    Line::kept("net/ipv4/tcp_no_ssthresh_metrics_save", "1\n"),
    Line::kept("net/ipv4/tcp_notsent_lowat", "4294967295\n"),
    Line::kept("net/ipv4/tcp_orphan_retries", "0\n"),
    Line::kept("net/ipv4/tcp_pacing_ca_ratio", "120\n"),
    Line::kept("net/ipv4/tcp_pacing_ss_ratio", "200\n"),
    Line::kept("net/ipv4/tcp_pingpong_thresh", "1\n"),
    Line::kept("net/ipv4/tcp_plb_cong_thresh", "128\n"),
    Line::kept("net/ipv4/tcp_plb_enabled", "0\n"),
    Line::kept("net/ipv4/tcp_plb_idle_rehash_rounds", "3\n"),
    Line::kept("net/ipv4/tcp_plb_rehash_rounds", "12\n"),
    Line::kept("net/ipv4/tcp_plb_suspend_rto_sec", "60\n"),
    Line::kept("net/ipv4/tcp_probe_interval", "600\n"),
    Line::kept("net/ipv4/tcp_probe_threshold", "8\n"),
    Line::kept("net/ipv4/tcp_recovery", "1\n"),
    Line::kept("net/ipv4/tcp_reflect_tos", "0\n"),
    Line::kept("net/ipv4/tcp_reordering", "3\n"),
    Line::kept("net/ipv4/tcp_retrans_collapse", "1\n"),
    Line::kept("net/ipv4/tcp_retries1", "3\n"),
    Line::kept("net/ipv4/tcp_retries2", "15\n"),
    Line::kept("net/ipv4/tcp_rfc1337", "0\n"),
    Line::kept("net/ipv4/tcp_rmem", "4096\t131072\t6291456\n"),
    Line::kept("net/ipv4/tcp_sack", "1\n"),
    Line::kept("net/ipv4/tcp_shrink_window", "0\n"),
    Line::kept("net/ipv4/tcp_slow_start_after_idle", "1\n"),
    Line::kept("net/ipv4/tcp_stdurg", "0\n"),
    Line::kept("net/ipv4/tcp_syn_linear_timeouts", "4\n"),
    Line::kept("net/ipv4/tcp_syn_retries", "6\n"),
    Line::kept("net/ipv4/tcp_synack_retries", "5\n"),
    Line::kept("net/ipv4/tcp_syncookies", "1\n"),
    Line::kept("net/ipv4/tcp_thin_linear_timeouts", "0\n"),
    Line::kept("net/ipv4/tcp_timestamps", "1\n"),
    Line::kept("net/ipv4/tcp_tso_rtt_log", "9\n"),
    Line::kept("net/ipv4/tcp_tso_win_divisor", "3\n"),
    Line::kept("net/ipv4/tcp_tw_reuse", "2\n"),
    Line::kept("net/ipv4/tcp_window_scaling", "1\n"),
    Line::kept("net/ipv4/tcp_wmem", "4096\t16384\t4194304\n"),
    Line::kept("net/ipv4/tcp_workaround_signed_windows", "0\n"),
    Line::kept("net/ipv4/udp_child_hash_entries", "0\n"),
    Line::kept("net/ipv4/udp_early_demux", "1\n"),
    Line::fixed("net/ipv4/udp_hash_entries", "-8192\n"),
    Line::kept("net/ipv4/udp_l3mdev_accept", "0\n"),
    Line::kept("net/ipv4/udp_rmem_min", "4096\n"),
    Line::kept("net/ipv4/udp_wmem_min", "4096\n"),
    Line::kept("net/ipv4/xfrm4_gc_thresh", "32768\n"),
    Line::directory("net/ipv6"),
    Line::kept("net/ipv6/anycast_src_echo_reply", "0\n"),
    Line::kept("net/ipv6/auto_flowlabels", "1\n"),
    Line::kept("net/ipv6/bindv6only", "0\n"),
    Line::new("net/ipv6/conf", 0o555, Content::Numbered(&Interfaces)),
    Line::directory("net/ipv6/conf/*"),
    Line::kept_text("net/ipv6/conf/*/accept_dad", by_interface::<0, 1, -1, 1>),
    Line::kept("net/ipv6/conf/*/accept_ra", "1\n"),
    Line::kept("net/ipv6/conf/*/accept_ra_defrtr", "1\n"),
    Line::kept("net/ipv6/conf/*/accept_ra_from_local", "0\n"),
    Line::kept("net/ipv6/conf/*/accept_ra_min_hop_limit", "1\n"),
    Line::kept("net/ipv6/conf/*/accept_ra_min_lft", "0\n"),
    Line::kept("net/ipv6/conf/*/accept_ra_mtu", "1\n"),
    Line::kept("net/ipv6/conf/*/accept_ra_pinfo", "1\n"),
    Line::kept("net/ipv6/conf/*/accept_ra_rt_info_max_plen", "0\n"),
    Line::kept("net/ipv6/conf/*/accept_ra_rt_info_min_plen", "0\n"),
    Line::kept("net/ipv6/conf/*/accept_ra_rtr_pref", "1\n"),
    Line::kept("net/ipv6/conf/*/accept_redirects", "1\n"),
    Line::kept("net/ipv6/conf/*/accept_source_route", "0\n"),
    Line::kept("net/ipv6/conf/*/accept_untracked_na", "0\n"),
    Line::kept("net/ipv6/conf/*/addr_gen_mode", "0\n"),
    Line::kept("net/ipv6/conf/*/autoconf", "1\n"),
    Line::kept("net/ipv6/conf/*/dad_transmits", "1\n"),
    Line::kept_text("net/ipv6/conf/*/disable_ipv6", by_interface::<0, 0, 0, 1>),
    Line::kept("net/ipv6/conf/*/disable_policy", "0\n"),
    Line::kept("net/ipv6/conf/*/drop_unicast_in_l2_multicast", "0\n"),
    Line::kept("net/ipv6/conf/*/drop_unsolicited_na", "0\n"),
    Line::kept("net/ipv6/conf/*/enhanced_dad", "1\n"),
    Line::kept("net/ipv6/conf/*/force_mld_version", "0\n"),
    Line::kept("net/ipv6/conf/*/force_tllao", "0\n"),
    Line::kept("net/ipv6/conf/*/forwarding", "0\n"),
    Line::kept("net/ipv6/conf/*/hop_limit", "64\n"),
    Line::kept("net/ipv6/conf/*/ignore_routes_with_linkdown", "0\n"),
    Line::kept("net/ipv6/conf/*/ioam6_enabled", "0\n"),
    Line::kept("net/ipv6/conf/*/ioam6_id", "65535\n"),
    Line::kept("net/ipv6/conf/*/ioam6_id_wide", "4294967295\n"),
    Line::kept("net/ipv6/conf/*/keep_addr_on_down", "0\n"),
    Line::kept("net/ipv6/conf/*/max_addresses", "16\n"),
    Line::kept("net/ipv6/conf/*/max_desync_factor", "600\n"),
    Line::fixed("net/ipv6/conf/*/mc_forwarding", "0\n"),
    Line::kept("net/ipv6/conf/*/mldv1_unsolicited_report_interval", "10000\n"),
    Line::kept("net/ipv6/conf/*/mldv2_unsolicited_report_interval", "1000\n"),
    Line::kept_text("net/ipv6/conf/*/mtu", by_interface::<1280, 1280, 65536, 1500>),
    Line::kept("net/ipv6/conf/*/ndisc_evict_nocarrier", "1\n"),
    Line::kept("net/ipv6/conf/*/ndisc_notify", "0\n"),
    Line::kept("net/ipv6/conf/*/ndisc_tclass", "0\n"),
    Line::kept("net/ipv6/conf/*/proxy_ndp", "0\n"),
    Line::kept("net/ipv6/conf/*/ra_defrtr_metric", "1024\n"),
    Line::kept("net/ipv6/conf/*/ra_honor_pio_life", "0\n"),
    Line::kept("net/ipv6/conf/*/regen_max_retry", "3\n"),
    Line::kept("net/ipv6/conf/*/router_probe_interval", "60\n"),
    Line::kept("net/ipv6/conf/*/router_solicitation_delay", "1\n"),
    Line::kept("net/ipv6/conf/*/router_solicitation_interval", "4\n"),
    Line::kept("net/ipv6/conf/*/router_solicitation_max_interval", "3600\n"),
    Line::kept("net/ipv6/conf/*/router_solicitations", "-1\n"),
    Line::kept("net/ipv6/conf/*/rpl_seg_enabled", "0\n"),
    Line::kept("net/ipv6/conf/*/seg6_enabled", "0\n"),
    Line::kept("net/ipv6/conf/*/seg6_require_hmac", "0\n"),
    Line::text("net/ipv6/conf/*/stable_secret", fail).with(0o600),
    Line::kept("net/ipv6/conf/*/suppress_frag_ndisc", "1\n"),
    Line::kept("net/ipv6/conf/*/temp_prefered_lft", "86400\n"),
    Line::kept("net/ipv6/conf/*/temp_valid_lft", "604800\n"),
    Line::kept("net/ipv6/conf/*/use_oif_addrs_only", "0\n"),
    Line::kept_text("net/ipv6/conf/*/use_tempaddr", by_interface::<0, 0, -1, 0>),
    Line::kept("net/ipv6/fib_multipath_hash_fields", "7\n"),
    Line::kept("net/ipv6/fib_multipath_hash_policy", "0\n"),
    Line::kept("net/ipv6/fib_notify_on_flag_change", "0\n"),
    Line::kept("net/ipv6/flowlabel_consistency", "1\n"),
    Line::kept("net/ipv6/flowlabel_reflect", "0\n"),
    Line::kept("net/ipv6/flowlabel_state_ranges", "0\n"),
    Line::kept("net/ipv6/fwmark_reflect", "0\n"),
    Line::kept("net/ipv6/idgen_delay", "1\n"),
    Line::kept("net/ipv6/idgen_retries", "3\n"),
    Line::kept("net/ipv6/ioam6_id", "16777215\n"),
    Line::kept("net/ipv6/ioam6_id_wide", "72057594037927935\n"),
    Line::kept("net/ipv6/ip6frag_high_thresh", "4194304\n"),
    Line::kept("net/ipv6/ip6frag_low_thresh", "3145728\n"),
    Line::kept("net/ipv6/ip6frag_time", "60\n"),
    Line::kept("net/ipv6/ip_nonlocal_bind", "0\n"),
    Line::kept("net/ipv6/max_dst_opts_length", "2147483647\n"),
    Line::kept("net/ipv6/max_dst_opts_number", "8\n"),
    Line::kept("net/ipv6/max_hbh_length", "2147483647\n"),
    Line::kept("net/ipv6/max_hbh_opts_number", "8\n"),
    Line::new("net/ipv6/neigh", 0o555, Content::Numbered(&Networks)),
    Line::directory("net/ipv6/neigh/*"),
    Line::kept("net/ipv6/neigh/*/anycast_delay", "100\n"),
    Line::kept("net/ipv6/neigh/*/app_solicit", "0\n"),
    Line::kept("net/ipv6/neigh/*/base_reachable_time", "30\n"),
    Line::kept("net/ipv6/neigh/*/base_reachable_time_ms", "30000\n"),
    Line::kept("net/ipv6/neigh/*/delay_first_probe_time", "5\n"),
    Line::kept("net/ipv6/neigh/*/gc_stale_time", "60\n"),
    Line::kept("net/ipv6/neigh/*/interval_probe_time_ms", "5000\n"),
    Line::kept("net/ipv6/neigh/*/locktime", "0\n"),
    Line::kept("net/ipv6/neigh/*/mcast_resolicit", "0\n"),
    Line::kept("net/ipv6/neigh/*/mcast_solicit", "3\n"),
    Line::kept("net/ipv6/neigh/*/proxy_delay", "80\n"),
    Line::kept("net/ipv6/neigh/*/proxy_qlen", "64\n"),
    Line::kept("net/ipv6/neigh/*/retrans_time", "1000\n"),
    Line::kept("net/ipv6/neigh/*/retrans_time_ms", "1000\n"),
    Line::kept("net/ipv6/neigh/*/ucast_solicit", "3\n"),
    Line::kept("net/ipv6/neigh/*/unres_qlen", "101\n"),
    Line::kept("net/ipv6/neigh/*/unres_qlen_bytes", "212992\n"),
    Line::kept("net/ipv6/seg6_flowlabel", "0\n"),
    Line::kept("net/ipv6/xfrm6_gc_thresh", "32768\n"),
    Line::directory("net/unix"),
    Line::kept("net/unix/max_dgram_qlen", "10\n"),
    Line::directory("user"),
    Line::kept("user/max_cgroup_namespaces", "39516\n"),
    Line::kept("user/max_fanotify_groups", "128\n"),
    Line::kept("user/max_fanotify_marks", "82218\n"),
    Line::kept("user/max_inotify_instances", "128\n"),
    Line::kept("user/max_inotify_watches", "1048576\n"),
    Line::kept("user/max_ipc_namespaces", "39516\n"),
    Line::kept("user/max_mnt_namespaces", "39516\n"),
    Line::kept("user/max_net_namespaces", "39516\n"),
    Line::kept("user/max_pid_namespaces", "39516\n"),
    Line::kept("user/max_time_namespaces", "39516\n"),
    Line::kept("user/max_user_namespaces", "39516\n"),
    Line::kept("user/max_uts_namespaces", "39516\n"),
    Line::directory("vm"),
    Line::kept("vm/admin_reserve_kbytes", "8192\n"),
    Line::new("vm/compact_memory", 0o200, Content::Setting(refuse, ignore_change)),
    Line::kept("vm/compact_unevictable_allowed", "1\n"),
    Line::kept("vm/compaction_proactiveness", "20\n"),
    Line::kept("vm/dirty_background_bytes", "0\n"),
    Line::kept("vm/dirty_background_ratio", "10\n"),
    Line::kept("vm/dirty_bytes", "0\n"),
    Line::kept("vm/dirty_expire_centisecs", "3000\n"),
    Line::kept("vm/dirty_ratio", "20\n"),
    Line::kept("vm/dirty_writeback_centisecs", "500\n"),
    Line::kept("vm/dirtytime_expire_seconds", "43200\n"),
    Line::new("vm/drop_caches", 0o200, Content::Setting(refuse, ignore_change)),
    Line::kept("vm/extfrag_threshold", "500\n"),
    Line::kept("vm/hugetlb_shm_group", "0\n"),
    Line::kept("vm/laptop_mode", "0\n"),
    Line::kept("vm/legacy_va_layout", "0\n"),
    Line::kept("vm/lowmem_reserve_ratio", "256\t256\t32\t0\t0\n"),
    Line::kept("vm/max_map_count", "1048576\n"),
    Line::kept("vm/memfd_noexec", "0\n"),
    Line::kept("vm/memory_failure_early_kill", "0\n"),
    Line::kept("vm/memory_failure_recovery", "1\n"),
    Line::kept("vm/min_free_kbytes", "45056\n"),
    Line::kept("vm/min_slab_ratio", "5\n"),
    Line::kept("vm/min_unmapped_ratio", "1\n"),
    Line::kept("vm/mmap_min_addr", "32768\n"),
    Line::fixed("vm/mmap_rnd_bits", "33\n").with(0o600),
    Line::fixed("vm/mmap_rnd_compat_bits", "16\n").with(0o600),
    Line::kept("vm/nr_hugepages", "0\n"),
    Line::kept("vm/nr_hugepages_mempolicy", "0\n"),
    Line::kept("vm/nr_overcommit_hugepages", "0\n"),
    Line::kept("vm/numa_stat", "1\n"),
    Line::kept("vm/numa_zonelist_order", "Node\n"),
    Line::kept("vm/oom_dump_tasks", "1\n"),
    Line::kept("vm/oom_kill_allocating_task", "0\n"),
    Line::kept("vm/overcommit_kbytes", "0\n"),
    // Nobody gets more than there is: the emulator has to take everything for used that a program may write
    // to. With 0 or 1, mimalloc and jemalloc would open far more than they need, 1 GB at once.
    Line::kept("vm/overcommit_memory", "2\n"),
    Line::kept("vm/overcommit_ratio", "50\n"),
    Line::kept("vm/page-cluster", "3\n"),
    Line::kept("vm/page_lock_unfairness", "5\n"),
    Line::kept("vm/panic_on_oom", "0\n"),
    Line::kept("vm/percpu_pagelist_high_fraction", "0\n"),
    Line::kept("vm/stat_interval", "1\n"),
    Line::fixed("vm/stat_refresh", "").with(0o600),
    Line::kept("vm/swappiness", "60\n"),
    Line::kept("vm/unprivileged_userfaultfd", "0\n"),
    Line::kept("vm/user_reserve_kbytes", "131072\n"),
    Line::kept("vm/vfs_cache_pressure", "100\n"),
    Line::kept("vm/watermark_boost_factor", "15000\n"),
    Line::kept("vm/watermark_scale_factor", "10\n"),
    Line::kept("vm/zone_reclaim_mode", "0\n"),
];
const _: () = assert!(is_valid(LINES));
