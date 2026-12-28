// Streams on open files: LibuvStreamWrap and ConnectionWrap in Node, and the part of libuv below them.

import { AsyncWrap } from './async.ts';
import { bytes, call, view } from './door.ts';
import { errorName } from './failures.ts';
import * as files from './files.ts';
import {
  beginRequest, endRequest, EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT, EPOLLRDHUP, unwatch, watch, whenReady,
} from './loop.ts';
import { callBack } from './requests.ts';
import { BUFFER, SMALL, SYS } from './system.ts';
import { type Done, EOF, StreamBase } from './stream-base.ts';

const EAGAIN = -11;
const EBADF = -9;
const EALREADY = -114;
const EINPROGRESS = -115;
const ECANCELED = -125;
const ENOTCONN = -107;

interface PendingWrite {
  done: Done;
  data: Uint8Array;
}

const READ_SIZE = 65_536;
const O_NONBLOCK = 0o4000;

export function setNonblocking(fd: number, isOn: boolean): number {
  const flags = call(SYS.fcntl, fd, 3);
  if (flags < 0) return flags;
  const wanted = isOn ? flags | O_NONBLOCK : flags & ~O_NONBLOCK;
  return wanted === flags ? 0 : call(SYS.fcntl, fd, 4, wanted);
}

/** A stream of bytes in both directions, on an open file. */
export class StreamWrap extends StreamBase {
  declare onconnection: unknown;
  #fd = -1;
  #isReading = false;
  #isListening = false;
  #connecting: AsyncWrap | undefined;
  #shutdown: Done | undefined;
  #writes: PendingWrite[] = [];
  /** Terminals wait until everything is written. */
  protected isBlocking = false;

  get fd(): number {
    return this.#fd;
  }

  protected adopt(fd: number): void {
    this.#fd = fd;
  }

  /** Watches for exactly what somebody waits for. */
  #update(): number {
    if (this.#fd < 0) return 0;
    let events = 0;
    if (this.#isReading || this.#isListening) events |= EPOLLIN;
    if (this.#writes.length || this.#connecting) events |= EPOLLOUT;
    this.setActive(this.#isReading || this.#isListening || Boolean(this.#connecting) || this.#writes.length > 0);
    return watch(this.#fd, events, (what) => this.#onEvents(what));
  }

  #onEvents(events: number): boolean {
    if (this.#connecting) {
      this.#finishConnect();
      return this.#isReading;
    }
    // First reading and then writing, as in libuv: that decides which of both finds out about an error.
    let hasMore = false;
    if (events & (EPOLLIN | EPOLLERR | EPOLLHUP | EPOLLRDHUP)) {
      if (this.#isListening) return this.#accept();
      if (this.#isReading) hasMore = this.#read();
    }
    if (this.#fd >= 0 && this.#writes.length && events & (EPOLLOUT | EPOLLERR | EPOLLHUP)) this.#continueWriting();
    return hasMore;
  }

  // --- Reading ----------------------------------------------------------------------------------------

  readStart(): number {
    if (this.#fd < 0) return ENOTCONN;
    if (this.#isReading) return 0;
    this.#isReading = true;
    const result = this.#update();
    if (result === -1) {
      // Files and folders are always ready, and `epoll` does not take them.
      whenReady(() => void this.#readAgain());
      return 0;
    }
    return result;
  }

  #readAgain(): void {
    if (this.#isReading && this.#read()) whenReady(() => this.#readAgain());
  }

  readStop(): number {
    this.#isReading = false;
    this.#update();
    return 0;
  }

  /** Reads once and tells the program. Returns whether there is probably more. */
  #read(): boolean {
    const size = Math.min(this.mostAtOnce, READ_SIZE);
    const count = this.receive(size);
    if (count === EAGAIN || count === -4) return false;
    if (count <= 0) {
      this.#isReading = false;
      this.#update();
      this.deliverEnd(count || EOF);
      return false;
    }
    this.deliver(bytes.subarray(BUFFER, BUFFER + count));
    // Whoever listens instead of the program may not be done with this part yet.
    return count === size && this.#isReading && !this.isDiverted;
  }

  protected receive(size: number): number {
    return call(SYS.read, this.#fd, BUFFER, size);
  }

  // --- Writing --------------------------------------------------------------------------------------------

  /** Writes what fits at once. Returns how much that was, or minus an error. */
  #tryWrite(data: Uint8Array): number {
    let done = 0;
    while (done < data.length) {
      const count = this.send(data.subarray(done));
      if (count === EAGAIN) {
        if (!this.isBlocking) break;
        waitFor(this.#fd, EPOLLOUT);
        continue;
      }
      if (count < 0) return count;
      done += count;
    }
    return done;
  }

  protected send(data: Uint8Array): number {
    return files.write(this.#fd, data, -1);
  }

  protected accept(data: Uint8Array, done: Done): number {
    if (this.#fd < 0) return EBADF;
    let count = 0;
    if (!this.#writes.length && !this.#connecting) {
      count = this.#tryWrite(data);
      if (count < 0) return count;
      if (count === data.length) return 0;
    }
    // The program may reuse its memory only after the callback, but nobody can be sure of that.
    this.#writes.push({ done, data: data.slice(count) });
    beginRequest();
    this.#update();
    return 1;
  }

  #continueWriting(): void {
    while (this.#writes.length) {
      const write = this.#writes[0]!;
      const done = this.#tryWrite(write.data);
      if (done >= 0 && done < write.data.length) {
        write.data = write.data.subarray(done);
        return;
      }
      this.#writes.shift();
      this.#finishWrite(write, done < 0 ? done : 0);
    }
    this.#update();
    this.#finishShutdown();
  }

  #finishWrite({ done }: PendingWrite, status: number): void {
    whenReady(() => {
      endRequest();
      done(status);
    });
  }

  getSendQueueSize(): number {
    return this.#writes.reduce((sum, { data }) => sum + data.length, 0);
  }

  get writeQueueSize(): number {
    return this.getSendQueueSize();
  }

  setBlocking(isBlocking: boolean): number {
    this.isBlocking = Boolean(isBlocking);
    return 0;
  }

  protected finish(done: Done): number {
    if (this.#fd < 0) return ENOTCONN;
    if (this.#shutdown) return EALREADY;
    this.#shutdown = done;
    beginRequest();
    if (!this.#writes.length) this.#finishShutdown();
    return 0;
  }

  #finishShutdown(): void {
    const done = this.#shutdown;
    if (!done) return;
    // Closing also comes here, maybe before the answer has arrived.
    this.#shutdown = undefined;
    const status = this.#fd < 0 ? ECANCELED : call(SYS.shutdown, this.#fd, 1);
    whenReady(() => {
      endRequest();
      done(status);
    });
  }

  // --- Connections --------------------------------------------------------------------------------------------

  listen(backlog: number): number {
    if (this.#fd < 0) return EBADF;
    const result = call(SYS.listen, this.#fd, backlog);
    if (result < 0) return result;
    this.#isListening = true;
    return this.#update();
  }

  /** An object for the other side of a new connection. */
  protected makePeer(): StreamWrap {
    throw new Error('This handle does not listen');
  }

  /** Takes one connection. Returns whether there may be another one. */
  #accept(): boolean {
    const fd = call(SYS.accept4, this.#fd, 0, 0, 0x80000 | O_NONBLOCK);
    if (fd === EAGAIN || fd === -103 || fd === -4) return fd !== EAGAIN; // ECONNABORTED, EINTR
    if (fd < 0) {
      callBack(this as any, 'onconnection', fd, undefined);
      return false;
    }
    const peer = this.makePeer();
    peer.adopt(fd);
    callBack(this as any, 'onconnection', 0, peer);
    return this.#isListening;
  }

  /** Connects to an address in the memory. */
  protected connectTo(request: AsyncWrap, address: number, length: number): number {
    if (this.#connecting) return EALREADY;
    const result = call(SYS.connect, this.#fd, address, length);
    if (result < 0 && result !== EINPROGRESS) {
      // Some errors come at once for local addresses, but the program expects them later.
      const isLate = result === -111 || result === -113 || result === -101 || result === -110;
      if (!isLate) return result;
    }
    this.#connecting = request;
    beginRequest();
    if (result === EINPROGRESS) return this.#update();
    this.setActive(true);
    whenReady(() => this.#finishConnect(result));
    return 0;
  }

  #finishConnect(known?: number): void {
    const request = this.#connecting;
    if (!request) return;
    const error = known ?? socketError(this.#fd);
    if (error === EINPROGRESS) return;
    this.#connecting = undefined;
    endRequest();
    this.#update();
    const isOk = error === 0;
    callBack(request as any, 'oncomplete', error, this, request, isOk, isOk);
    if (isOk) this.#continueWriting();
  }

  // --- The end --------------------------------------------------------------------------------------------------

  protected override release(): void {
    const fd = this.#fd;
    if (fd >= 0) {
      unwatch(fd);
      this.#fd = -1;
      // The first three stay open for whatever the process still has to say.
      if (fd > 2) files.close(fd);
    }
    this.#isReading = false;
    this.#isListening = false;
    const connecting = this.#connecting;
    this.#connecting = undefined;
    if (connecting) {
      whenReady(() => {
        endRequest();
        callBack(connecting as any, 'oncomplete', ECANCELED, this, connecting, false, false);
      });
    }
    for (const write of this.#writes.splice(0)) this.#finishWrite(write, ECANCELED);
    this.#finishShutdown();
  }

  /** Gives the open file away, to a child or another handle. */
  detach(): number {
    const fd = this.#fd;
    if (fd >= 0) unwatch(fd);
    this.#fd = -1;
    return fd;
  }
}

/** What went wrong with a socket, or 0. */
export function socketError(fd: number): number {
  view.setInt32(SMALL + 8, 4, true);
  const result = call(SYS.getsockopt, fd, 1, 4, SMALL, SMALL + 8); // SOL_SOCKET, SO_ERROR
  return result < 0 ? result : -view.getInt32(SMALL, true);
}

/** Waits until something can happen to an open file. Nothing else happens in the meantime. */
export function waitFor(fd: number, events: number, timeout = -1): number {
  view.setInt32(SMALL, fd, true);
  view.setUint32(SMALL + 4, events, true);
  let time = 0;
  if (timeout >= 0) {
    time = SMALL + 16;
    view.setBigInt64(time, BigInt(Math.floor(timeout / 1000)), true);
    view.setBigInt64(time + 8, BigInt(Math.floor((timeout % 1000) * 1e6)), true);
  }
  return call(SYS.ppoll, SMALL, 1, time, 0, 8);
}

/** Fills in what C++ reports about an error of a handle that is being created. */
export function reportInit(context: Record<string, unknown>, error: number, syscall: string, text: string): void {
  Object.assign(context, { errno: error, code: errorName(error), message: text, syscall });
}
