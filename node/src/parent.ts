// `process.parentPort`: how a program talks to whoever has started its worker, with the objects of Electron's utility
// processes. That is what VS Code's desktop extension host expects.

import type EventEmitterType from 'node:events';
import { environment } from './environment.ts';
import { whenReady, Keeper } from './loop.ts';
import { listenTo } from './natives.ts';

/** Makes a port of the browser look like Electron's `MessagePortMain`. */
function wrap(port: MessagePort): EventEmitterType {
  const EventEmitter = environment.requireBuiltin('events') as typeof EventEmitterType;
  const emitter = new EventEmitter();
  const keeper = new Keeper();
  keeper.setActive(true);
  listenTo(port, 'message', ({ data }) =>
    // The program works with bytes, and the browser gives them as a memory.
    whenReady(() => emitter.emit('message', { data: data instanceof ArrayBuffer ? new Uint8Array(data) : data, ports: [] })));
  listenTo(port, 'close', () => {
    keeper.setActive(false);
    whenReady(() => emitter.emit('close'));
  });
  return Object.assign(emitter, {
    start: () => port.start(),
    close: () => port.close(),
    postMessage(message: unknown) {
      if (!ArrayBuffer.isView(message)) return port.postMessage(message);
      // A copy, because the program goes on with its own.
      const { buffer } = new Uint8Array(message.buffer, message.byteOffset, message.byteLength).slice();
      port.postMessage(buffer, [buffer]);
    },
  });
}

/** Tells the program about the port as soon as it listens. */
export function setParentPort(port: MessagePort): void {
  const EventEmitter = environment.requireBuiltin('events') as typeof EventEmitterType;
  const parent = new EventEmitter();
  const wrapped = wrap(port);
  parent.on('newListener', (name) => {
    if (name === 'message') whenReady(() => parent.emit('message', { data: undefined, ports: [wrapped] }));
  });
  Object.defineProperty(environment.process, 'parentPort', { value: parent, enumerable: true, configurable: true });
}
