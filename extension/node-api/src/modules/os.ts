// `os`: about the container.

import { getHost } from '../host.ts';

export const EOL = '\n';
export const devNull = '/dev/null';
export const constants = { signals: { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGUSR1: 10, SIGTERM: 15 }, errno: {}, priority: {} };
export const homedir = () => getHost().home;
export const tmpdir = () => '/tmp';
export const platform = () => 'linux';
export const type = () => 'Linux';
export const arch = () => 'arm64';
export const machine = () => 'aarch64';
export const release = () => '6.12.0';
export const version = () => '#1 SMP';
export const endianness = () => 'LE';
export const hostname = () => getHost().env.HOSTNAME ?? 'localhost';
export const userInfo = () => ({ username: getHost().user, uid: getHost().user === 'root' ? 0 : 1000, gid: getHost().user === 'root' ? 0 : 1000, shell: '/bin/sh', homedir: homedir() });
export const cpus = () => Array.from({ length: navigator.hardwareConcurrency || 4 }, () => ({ model: '', speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }));
export const availableParallelism = () => navigator.hardwareConcurrency || 4;
export const totalmem = () => 4 * 2 ** 30;
export const freemem = () => 2 * 2 ** 30;
export const loadavg = () => [0, 0, 0];
export const uptime = () => performance.now() / 1000;
export const networkInterfaces = () => ({ lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }] });

export default {
  EOL, devNull, constants, homedir, tmpdir, platform, type, arch, machine, release, version, endianness, hostname, userInfo, cpus, availableParallelism, totalmem, freemem, loadavg, uptime, networkInterfaces,
};
