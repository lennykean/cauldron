// `internalBinding` of `stream_wrap`, `tty_wrap`, `pipe_wrap` and `tcp_wrap`.

import { AsyncWrap } from '../async.ts';
import { bytes, call, view } from '../door.ts';
import { description } from '../environment.ts';
import { errorText } from '../failures.ts';
import * as files from '../files.ts';
import { reportInit, setNonblocking, StreamWrap } from '../handles.ts';
import { beginRequest, endRequest, whenReady } from '../loop.ts';
import { callBack } from '../requests.ts';
import { putPath, SMALL, SYS } from '../system.ts';
import { type Address, AF_INET, AF_INET6, askAddress, putAddress, setOption } from '../sockets.ts';
import { ShutdownWrap, streamState, WriteWrap } from '../stream-base.ts';
import { atExit } from '../ending.ts';
import { isTerminal } from './util.ts';

export const makeStreamWrap = () => ({
  ...description.bindings.stream_wrap,
  ShutdownWrap,
  WriteWrap,
  LibuvStreamWrap: StreamWrap,
  streamBaseState: streamState,
});

// --- Terminals ---------------------------------------------------------------------------------------------

const TCGETS = 0x5401;
const TCSETSW = 0x5403;
const TIOCGWINSZ = 0x5413;
const TERMIOS_SIZE = 36;

/** The settings of terminals before this process has changed them, by their files. */
const settings = new Map<number, Uint8Array>();

function restore(fd: number): number {
  const before = settings.get(fd);
  if (!before) return 0;
  settings.delete(fd);
  bytes.set(before, SMALL);
  return call(SYS.ioctl, fd, TCSETSW, SMALL);
}

atExit(() => [...settings.keys()].forEach(restore));

/** Bits of `struct termios`. */
const BRKINT = 2, ICRNL = 0o400, INPCK = 0o20, ISTRIP = 0o40, IXON = 0o2000, ONLCR = 4, OPOST = 1, CS8 = 0o60;
const ECHO = 0o10, ICANON = 2, IEXTEN = 0o100000, ISIG = 1, CSIZE = 0o60, PARENB = 0o400, ECHONL = 0o100;
const IGNBRK = 1, PARMRK = 0o10, INLCR = 0o100, IGNCR = 0o200;

class TTY extends StreamWrap {
  protected override isBlocking = true;

  constructor(fd: number, context: Record<string, unknown>) {
    super('TTYWRAP');
    if (!isTerminal(fd)) reportInit(context, -22, 'uv_tty_init', errorText(-22));
    else this.adopt(fd);
  }

  getWindowSize(size: number[]): number {
    const result = call(SYS.ioctl, this.fd, TIOCGWINSZ, SMALL);
    if (result < 0) return result;
    size[0] = view.getUint16(SMALL + 2, true);
    size[1] = view.getUint16(SMALL, true);
    return 0;
  }

  setRawMode(mode: number): number {
    const { fd } = this;
    if (!mode) return restore(fd);
    const result = call(SYS.ioctl, fd, TCGETS, SMALL);
    if (result < 0) return result;
    if (!settings.has(fd)) settings.set(fd, bytes.slice(SMALL, SMALL + TERMIOS_SIZE));
    bytes.set(settings.get(fd)!, SMALL);
    const change = (index: number, off: number, on: number) => {
      const at = SMALL + 4 * index;
      view.setUint32(at, (view.getUint32(at, true) & ~off) | on, true);
    };
    if (mode === description.bindings.tty_wrap.UV_TTY_MODE_IO) {
      change(0, IGNBRK | BRKINT | PARMRK | ISTRIP | INLCR | IGNCR | ICRNL | IXON, 0);
      change(1, OPOST, 0);
      change(2, CSIZE | PARENB, CS8);
      change(3, ECHO | ECHONL | ICANON | ISIG | IEXTEN, 0);
    } else {
      change(0, BRKINT | ICRNL | INPCK | ISTRIP | IXON, 0);
      change(1, 0, ONLCR);
      change(2, 0, CS8);
      change(3, ECHO | ICANON | IEXTEN | ISIG, 0);
    }
    bytes[SMALL + 17 + 6] = 1; // VMIN
    bytes[SMALL + 17 + 5] = 0; // VTIME
    return call(SYS.ioctl, fd, TCSETSW, SMALL);
  }
}

export const makeTty = () => ({
  ...description.bindings.tty_wrap,
  TTY,
  isTTY: (fd: number) => isTerminal(fd),
});

// --- Pipes and local sockets ----------------------------------------------------------------------------------

const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SOCK_FLAGS = 0x80000 | 0o4000; // SOCK_CLOEXEC, SOCK_NONBLOCK
const MOST_LOCAL_PATH = 108;

/** Writes `struct sockaddr_un`. Returns its length, or minus an error. */
function putLocalAddress(at: number, path: string): number {
  const length = putPath(at + 2, path);
  if (length < 0) return length;
  if (length >= MOST_LOCAL_PATH) return -22;
  view.setUint16(at, AF_UNIX, true);
  // An address that begins with a zero is no file, and ends where the text ends.
  return 2 + length + (path.startsWith('\0') ? 0 : 1);
}

const { SOCKET, SERVER, IPC } = description.pipe;

export class Pipe extends StreamWrap {
  #path: string | undefined;
  readonly isChannel: boolean;

  constructor(type: number) {
    super(type === SERVER ? 'PIPESERVERWRAP' : 'PIPEWRAP');
    this.isChannel = type === IPC;
  }

  open(fd: number): number {
    const result = setNonblocking(fd, true);
    if (result < 0) return result;
    this.adopt(fd);
    return 0;
  }

  bind(path: string): number {
    if (this.fd >= 0) return -22;
    const fd = call(SYS.socket, AF_UNIX, SOCK_STREAM | SOCK_FLAGS, 0);
    if (fd < 0) return fd;
    const length = putLocalAddress(SMALL, path);
    const result = length < 0 ? length : call(SYS.bind, fd, SMALL, length);
    if (result < 0) {
      files.close(fd);
      return result === -2 ? -13 : result; // As in libuv: ENOENT becomes EACCES.
    }
    this.adopt(fd);
    if (!path.startsWith('\0')) this.#path = path;
    return 0;
  }

  protected override makePeer(): StreamWrap {
    return new Pipe(SOCKET);
  }

  connect(request: AsyncWrap, path: string): number {
    if (this.fd < 0) {
      const fd = call(SYS.socket, AF_UNIX, SOCK_STREAM | SOCK_FLAGS, 0);
      if (fd < 0) return fd;
      this.adopt(fd);
    }
    const length = putLocalAddress(SMALL, path);
    if (length < 0) return length;
    // Whatever is wrong with the path is told later.
    const result = this.connectTo(request, SMALL, length);
    return result < 0 ? reportLater(this, request, result) : result;
  }

  fchmod(mode: number): number {
    if (!this.#path) return -9;
    const bits = (mode & 1 ? 0o444 : 0) | (mode & 2 ? 0o222 : 0);
    return files.stat(this.#path) < 0 ? -2 : files.chmod(this.#path, files.statMode() | bits);
  }

  protected override release(): void {
    if (this.#path) files.unlink(this.#path);
    super.release();
  }
}

/** Tells about an error of `connect` as if it had taken some time. */
function reportLater(handle: StreamWrap, request: AsyncWrap, error: number): number {
  beginRequest();
  whenReady(() => {
    endRequest();
    callBack(request, 'oncomplete', error, handle, request, false, false);
  });
  return 0;
}

class PipeConnectWrap extends AsyncWrap {
  constructor() {
    super('PIPECONNECTWRAP');
  }
}

export const makePipe = () => ({ Pipe, PipeConnectWrap, constants: description.pipe });

// --- TCP --------------------------------------------------------------------------------------------------------

const SOL_SOCKET = 1;
const IPPROTO_TCP = 6;
const IPPROTO_IPV6 = 41;

export class TCP extends StreamWrap {
  /** Linux reports some errors of `bind` only here, and so does libuv. */
  #delayedError = 0;

  constructor(type: number) {
    super(type === description.tcp.SERVER ? 'TCPSERVERWRAP' : 'TCPWRAP');
  }

  open(fd: number): number {
    const result = setNonblocking(fd, true);
    if (result < 0) return result;
    this.adopt(fd);
    return 0;
  }

  #open(isV6: boolean): number {
    if (this.fd >= 0) return this.fd;
    const fd = call(SYS.socket, isV6 ? AF_INET6 : AF_INET, SOCK_STREAM | SOCK_FLAGS, 0);
    if (fd >= 0) this.adopt(fd);
    return fd;
  }

  #bind(address: string, port: number, isV6: boolean, flags = 0): number {
    const fd = this.#open(isV6);
    if (fd < 0) return fd;
    setOption(fd, SOL_SOCKET, 2, 1); // SO_REUSEADDR
    if (isV6) setOption(fd, IPPROTO_IPV6, 26, flags & description.tcp.UV_TCP_IPV6ONLY ? 1 : 0); // IPV6_V6ONLY
    if (flags & description.tcp.UV_TCP_REUSEPORT) setOption(fd, SOL_SOCKET, 15, 1);
    const length = putAddress(SMALL, address, port, isV6);
    if (length < 0) return length;
    const result = call(SYS.bind, fd, SMALL, length);
    this.#delayedError = result === -98 ? result : 0; // EADDRINUSE
    return result === -98 ? 0 : result;
  }

  bind(address: string, port: number, flags?: number): number {
    return this.#bind(address, port, false, flags);
  }

  bind6(address: string, port: number, flags?: number): number {
    return this.#bind(address, port, true, flags);
  }

  override listen(backlog: number): number {
    if (this.#delayedError) return this.#delayedError;
    const fd = this.#open(false);
    return fd < 0 ? fd : super.listen(backlog);
  }

  protected override makePeer(): StreamWrap {
    return new TCP(description.tcp.SOCKET);
  }

  #connect(request: AsyncWrap, address: string, port: number, isV6: boolean): number {
    const fd = this.#open(isV6);
    if (fd < 0) return fd;
    if (this.#delayedError) return reportLater(this, request, this.#delayedError);
    const length = putAddress(SMALL, address, port, isV6);
    return length < 0 ? length : this.connectTo(request, SMALL, length);
  }

  connect(request: AsyncWrap, address: string, port: number): number {
    return this.#connect(request, ...this.placeFor(address, port), false);
  }

  connect6(request: AsyncWrap, address: string, port: number): number {
    return this.#connect(request, address, port, true);
  }

  getsockname(to: Partial<Address>): number {
    return this.#delayedError || askAddress(this.fd, SYS.getsockname, to);
  }

  getpeername(to: Partial<Address>): number {
    return askAddress(this.fd, SYS.getpeername, to);
  }

  setNoDelay(isOn: boolean): number {
    return this.fd < 0 ? 0 : setOption(this.fd, IPPROTO_TCP, 1, isOn ? 1 : 0);
  }

  setKeepAlive(isOn: boolean, delay: number): number {
    if (this.fd < 0) return 0;
    const result = setOption(this.fd, SOL_SOCKET, 9, isOn ? 1 : 0);
    if (result < 0 || !isOn || !delay) return result;
    return setOption(this.fd, IPPROTO_TCP, 4, delay); // TCP_KEEPIDLE
  }

  setTypeOfService(value: number): number {
    return setOption(this.fd, 0, 1, value);
  }

  getTypeOfService(): number {
    view.setInt32(SMALL + 8, 4, true);
    const result = call(SYS.getsockopt, this.fd, 0, 1, SMALL, SMALL + 8);
    return result < 0 ? result : view.getInt32(SMALL, true);
  }

  /** Ends the connection so that the other side notices that something is wrong. */
  reset(callback?: unknown): number {
    view.setInt32(SMALL, 1, true); // SO_LINGER, for no time.
    view.setInt32(SMALL + 4, 0, true);
    call(SYS.setsockopt, this.fd, SOL_SOCKET, 13, SMALL, 8);
    this.close(callback);
    return 0;
  }
}

class TCPConnectWrap extends AsyncWrap {
  constructor() {
    super('TCPCONNECTWRAP');
  }
}

export const makeTcp = () => ({ TCP, TCPConnectWrap, constants: description.tcp });
