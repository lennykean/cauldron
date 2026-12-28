// `internalBinding('process_methods')`, `credentials` and `os`: node_process_methods.cc, node_credentials.cc and
// node_os.cc.

import { address as addressOf, bytes, call, view } from '../door.ts';
import { environment, Exit } from '../environment.ts';
import { codedError, errorName, errorText, systemError } from '../failures.ts';
import * as files from '../files.ts';
import { now } from '../natives.ts';
import { withOwnFrames } from '../stacks.ts';
import { BUFFER, exit, getTextToZero, OTHER_PATH, PATH, putPath, putText, SMALL, STAT, SYS, writeAll } from '../system.ts';
import { decodeUtf8 } from '../text.ts';
import { parseEnv } from './util.ts';
import { variable } from '../variables.ts';
import { ownStart } from '../threads.ts';

const hrtimeBuffer = new Uint32Array(3);
const nanoseconds = new BigUint64Array(hrtimeBuffer.buffer, 0, 1);

/** Milliseconds between the browser's clock of this worker and the monotonic clock of the machine. */
let offset = 0;
export const setClock = (milliseconds: number): void => void (offset = milliseconds);
/** Nanoseconds on the monotonic clock. */
const monotonic = (): bigint => BigInt(Math.round((now() + offset) * 1e6));

let began = 0;
export const markStart = (): void => void (began = now());

const throwSystem = (...args: Parameters<typeof systemError>): never => {
  throw withOwnFrames(() => systemError(...args));
};

export function currentFolder(): string {
  const main = ownStart();
  if (main) {
    // The first thread may have changed the folder of what is one process for the program.
    const folder = files.readlink(`/proc/${main.pid}/cwd`);
    if (typeof folder === 'string') changeFolder(folder);
  }
  const result = call(SYS.getcwd, PATH, 4096);
  if (result < 0) {
    throwSystem(result, 'uv_cwd', undefined, undefined, 'process.cwd failed with error '
      + `${errorText(result)}, the current working directory was likely removed without changing the working directory`);
  }
  return getTextToZero(PATH);
}

export function changeFolder(path: string): number {
  const length = putPath(PATH, path);
  return length < 0 ? length : call(SYS.chdir, PATH);
}

/** The path of the program file, without links. */
export function readProgramPath(): string {
  const path = files.readlink('/proc/self/exe');
  return typeof path === 'number' ? environment.program.file : path;
}

/** Reads a small file of the system, or nothing. */
export function readSystemFile(path: string): string {
  const content = files.readFile(path);
  return typeof content === 'number' ? '' : decodeUtf8(content, 0, content.length);
}

const seconds = (at: number): number => Number(view.getBigInt64(at, true)) * 1e6 + Number(view.getBigInt64(at + 8, true));

function readUsage(who: number): void {
  const result = call(SYS.getrusage, who, STAT);
  if (result < 0) throwSystem(result, 'uv_getrusage');
}

const cpuUsage = (who: number) => (values: Float64Array) => {
  readUsage(who);
  values[0] = seconds(STAT);
  values[1] = seconds(STAT + 16);
};

function resourceUsage(values: Float64Array): void {
  readUsage(0);
  values[0] = seconds(STAT);
  values[1] = seconds(STAT + 16);
  for (let index = 2; index < 16; index++) values[index] = Number(view.getBigInt64(STAT + 32 + 8 * (index - 2), true));
}

const rss = (): number => {
  const pages = Number(readSystemFile('/proc/self/statm').split(' ')[1]);
  return Math.max(pages * 4096 || 0, bytes.length);
};

function sysinfo(): { uptime: number; loads: number[]; total: number; free: number } {
  call(SYS.sysinfo, STAT);
  const unit = view.getUint32(STAT + 104, true) || 1;
  const word = (index: number) => Number(view.getBigUint64(STAT + 8 * index, true));
  return { uptime: word(0), loads: [1, 2, 3].map((index) => word(index) / 65_536), total: word(4) * unit, free: word(5) * unit };
}

/** What the engine really uses is a secret of the browser. This is about what a program of this size needs. */
const HEAP = 32 * 2 ** 20;

function patchProcessObject(process: Record<string, unknown>): void {
  let title = environment.argv[0] ?? 'node';
  const define = (name: string, descriptor: PropertyDescriptor) =>
    Object.defineProperty(process, name, { enumerable: true, configurable: true, ...descriptor });
  define('title', {
    get: () => title,
    set(value) {
      title = String(value);
      putText(SMALL, title.slice(0, 15).replace(/[^\x20-\x7e]/g, '?'));
      call(167, 15, SMALL); // prctl(PR_SET_NAME)
    },
  });
  define('argv', { value: [...environment.argv], writable: true });
  define('execArgv', { value: [...environment.execArgv], writable: true });
  define('versions', { value: process.versions, writable: false, configurable: false });
  define('pid', { value: ownStart()?.pid ?? call(SYS.getpid), writable: false });
  define('ppid', { get: () => call(SYS.getppid) });
  define('execPath', { value: environment.execPath, writable: true });
  let debugPort = environment.options['--inspect-port']?.port ?? 9229;
  define('debugPort', {
    get: () => debugPort,
    set: (value) => {
      debugPort = Number(value);
    },
  });
}

const ENOSYS = -38;
const nothing = () => {};

export const makeProcessMethods = () => ({
  hrtimeBuffer,
  hrtime() {
    const time = monotonic();
    const whole = time / 1_000_000_000n;
    hrtimeBuffer[0] = Number(whole >> 32n);
    hrtimeBuffer[1] = Number(whole & 0xffff_ffffn);
    hrtimeBuffer[2] = Number(time % 1_000_000_000n);
  },
  hrtimeBigInt() {
    nanoseconds[0] = monotonic();
  },
  uptime: () => (now() - began) / 1000,
  cpuUsage: cpuUsage(0),
  threadCpuUsage: cpuUsage(1),
  resourceUsage,
  memoryUsage(values: Float64Array) {
    values[0] = rss();
    values[1] = HEAP;
    values[2] = HEAP * 0.75;
    values[3] = bytes.length;
    values[4] = 0;
  },
  rss,
  constrainedMemory: () => Number(readSystemFile('/sys/fs/cgroup/memory.max').trim()) || 0,
  availableMemory: () => sysinfo().free,

  cwd: currentFolder,
  chdir(path: string) {
    const result = changeFolder(path);
    if (result >= 0) return;
    // Where it still is belongs to the error, if that folder is there.
    const length = call(SYS.getcwd, PATH, 4096);
    throwSystem(result, 'chdir', length < 0 ? '' : getTextToZero(PATH), path);
  },
  umask(mask?: number) {
    const before = call(SYS.umask, mask ?? 0);
    if (mask === undefined) call(SYS.umask, before);
    return before;
  },
  _kill: (pid: number, signal: number) => call(SYS.kill, pid, signal),
  abort() {
    call(SYS.kill, call(SYS.getpid), 6);
    exit(134);
  },
  causeSegfault: () => call(SYS.kill, call(SYS.getpid), 11),
  reallyExit(code: unknown) {
    environment.exit[Exit.IsExiting] = 1;
    exit(Number(code) | 0);
  },
  /** The process is that of the program that makes the calls, and it cannot become another one. */
  execve: (path: string) => throwSystem(ENOSYS, 'execve', path),
  dlopen(_module: object, path: string) {
    throw codedError(Error, 'ERR_DLOPEN_FAILED',
      `${path}: this Node runs on the browser's own engine, and cannot load code for a processor`);
  },

  _rawDebug: (text: string) => writeAll(2, `${text}\n`),
  _debugProcess: nothing,
  _debugEnd: nothing,
  resetStdioForTesting: nothing,
  setEmitWarningSync: nothing,
  _getActiveRequests: () => [],
  _getActiveHandles: () => [],
  getActiveResourcesInfo: () => [],
  patchProcessObject,
  loadEnvFile(path: string) {
    const content = files.readFile(path);
    if (typeof content === 'number') return throwSystem(content, 'open', path);
    const env = environment.process.env as Record<string, string>;
    for (const [name, value] of Object.entries(parseEnv(decodeUtf8(content, 0, content.length)))) env[name] ??= value;
  },
});


// --- Users ----------------------------------------------------------------------------------------------------

/** Finds a line of /etc/passwd or /etc/group by its name or number. */
function findEntry(file: string, wanted: string | number): string[] | undefined {
  const lines = readSystemFile(file).split('\n').map((line) => line.split(':'));
  return lines.find((entry) => (typeof wanted === 'number' ? entry[2] === String(wanted) : entry[0] === wanted));
}

const userId = (user: string | number): number | undefined =>
  (typeof user === 'number' ? user : Number(findEntry('/etc/passwd', user)?.[2] ?? NaN));
const groupId = (group: string | number): number | undefined =>
  (typeof group === 'number' ? group : Number(findEntry('/etc/group', group)?.[2] ?? NaN));

/** Returns 1 if there is no such user or group. */
const setter = (syscall: string, find: (who: string | number) => number | undefined, act: (id: number) => number) =>
  (who: string | number) => {
    const id = find(who);
    if (id === undefined || Number.isNaN(id)) return 1;
    const result = act(id);
    if (result < 0) throwSystem(result, syscall);
    return 0;
  };

function groups(): number[] {
  const count = call(SYS.getgroups, 64, STAT);
  const list = Array.from({ length: Math.max(count, 0) }, (_, index) => view.getUint32(STAT + 4 * index, true));
  const own = call(SYS.getegid);
  return list.includes(own) ? list : [...list, own];
}

function setGroups(list: number[]): number {
  list.forEach((group, index) => view.setUint32(BUFFER + 4 * index, group, true));
  return call(SYS.setgroups, list.length, BUFFER);
}

export const makeCredentials = () => ({
  implementsPosixCredentials: true,
  safeGetenv: (name: string) => variable(name),
  getTempDir: () => {
    const folder = variable('TMPDIR') ?? variable('TMP') ?? variable('TEMP') ?? '/tmp';
    return folder.length > 1 && folder.endsWith('/') ? folder.slice(0, -1) : folder;
  },
  getuid: () => call(SYS.getuid),
  geteuid: () => call(SYS.geteuid),
  getgid: () => call(SYS.getgid),
  getegid: () => call(SYS.getegid),
  getgroups: groups,
  setuid: setter('setuid', userId, (id) => call(SYS.setuid, id)),
  seteuid: setter('seteuid', userId, (id) => call(SYS.setresuid, -1, id, -1)),
  setgid: setter('setgid', groupId, (id) => call(SYS.setgid, id)),
  setegid: setter('setegid', groupId, (id) => call(SYS.setresgid, -1, id, -1)),
  setgroups(list: (string | number)[]) {
    const ids = list.map(groupId);
    const missing = ids.findIndex((id) => id === undefined || Number.isNaN(id));
    if (missing >= 0) return missing + 1;
    const result = setGroups(ids as number[]);
    if (result < 0) throwSystem(result, 'setgroups');
    return 0;
  },
  initgroups(user: string | number, extra: string | number) {
    const entry = findEntry('/etc/passwd', user);
    if (!entry) return 1;
    const group = groupId(extra);
    if (group === undefined || Number.isNaN(group)) return 2;
    const more = readSystemFile('/etc/group').split('\n').map((line) => line.split(':'))
      .filter((line) => (line[3] ?? '').split(',').includes(entry[0]!)).map((line) => Number(line[2]));
    const result = setGroups([...new Set([group, ...more])]);
    if (result < 0) throwSystem(result, 'initgroups');
    return 0;
  },
});

// --- The system -------------------------------------------------------------------------------------------------

interface Context {
  syscall?: string;
  code?: string;
  message?: string;
  errno?: number;
}

const report = (context: Context, syscall: string, error: number): undefined => {
  Object.assign(context, { syscall, code: errorName(error), message: errorText(error), errno: error });
  return undefined;
};

/** The parts of `struct utsname`. */
function uname(index: number): string {
  call(SYS.uname, OTHER_PATH);
  return getTextToZero(OTHER_PATH + 65 * index);
}

const processors = (): string[] =>
  readSystemFile('/proc/stat').split('\n').filter((line) => /^cpu\d/.test(line));

function getCPUs(): unknown[] {
  const model = /^model name\s*:\s*(.*)$/m.exec(readSystemFile('/proc/cpuinfo'))?.[1] ?? 'unknown';
  return processors().flatMap((line) => {
    const [user, nice, system, idle, , irq] = line.split(/\s+/).slice(1).map((ticks) => Number(ticks) * 10);
    return [model, 0, user, nice, system, idle, irq];
  });
}

const SIOCGIFCONF = 0x8912;
const SIOCGIFNETMASK = 0x891b;
const SIOCGIFHWADDR = 0x8927;
const SIOCGIFFLAGS = 0x8913;
const IFF_LOOPBACK = 8;

/** A flat list, with seven values for each address. */
function getInterfaceAddresses(): unknown[] {
  const socket = call(SYS.socket, 2, 1, 0);
  if (socket < 0) return [];
  const list = BUFFER + 64;
  view.setInt32(BUFFER, 4096, true);
  view.setBigUint64(BUFFER + 8, BigInt(addressOf(list)), true);
  const found: unknown[] = [];
  const length = call(SYS.ioctl, socket, SIOCGIFCONF, BUFFER) < 0 ? 0 : view.getInt32(BUFFER, true);
  const address = (at: number) => Array.from(bytes.subarray(at, at + 4)).join('.');
  for (let at = list; at < list + length; at += 40) {
    const name = getTextToZero(at);
    const ip = address(at + 20);
    const ask = (what: number) => {
      bytes.copyWithin(SMALL, at, at + 40);
      return call(SYS.ioctl, socket, what, SMALL);
    };
    ask(SIOCGIFFLAGS);
    const isInternal = (view.getUint16(SMALL + 16, true) & IFF_LOOPBACK) !== 0;
    ask(SIOCGIFNETMASK);
    const mask = address(SMALL + 20);
    ask(SIOCGIFHWADDR);
    const mac = Array.from(bytes.slice(SMALL + 18, SMALL + 24), (byte) => byte.toString(16).padStart(2, '0')).join(':');
    found.push(name, ip, mask, 'IPv4', isInternal ? '00:00:00:00:00:00' : mac, isInternal, -1);
  }
  files.close(socket);
  return found;
}

const NICE_BIAS = 20;

export const makeOs = () => ({
  isBigEndian: false,
  getHostname: () => uname(1),
  getOSInformation: () => [uname(0), uname(3), uname(2), uname(4)],
  getLoadAvg(values: Float64Array) {
    sysinfo().loads.forEach((load, index) => (values[index] = load));
  },
  getUptime: () => sysinfo().uptime,
  getTotalMem: () => sysinfo().total,
  getFreeMem: () => Number(/^MemAvailable:\s*(\d+)/m.exec(readSystemFile('/proc/meminfo'))?.[1] ?? 0) * 1024 || sysinfo().free,
  getAvailableParallelism: () => processors().length || 1,
  getCPUs,
  getInterfaceAddresses,
  getHomeDirectory: () => variable('HOME') ?? findEntry('/etc/passwd', call(SYS.getuid))?.[5] ?? '/',
  getUserInfo(_options: unknown, context: Context) {
    const uid = call(SYS.getuid);
    const entry = findEntry('/etc/passwd', uid);
    if (!entry) return report(context, 'uv_os_get_passwd', -2);
    return { __proto__: null, uid, gid: Number(entry[3]), username: entry[0], homedir: entry[5], shell: entry[6] || null };
  },
  getPriority(pid: number, context: Context) {
    const result = call(SYS.getpriority, 0, pid);
    return result < 0 ? report(context, 'uv_os_getpriority', result) : NICE_BIAS - result;
  },
  setPriority(pid: number, priority: number, context: Context) {
    const result = call(SYS.setpriority, 0, pid, priority);
    if (result < 0) report(context, 'uv_os_setpriority', result);
    return result;
  },
});

