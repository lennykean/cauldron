/**
 * Starts the real engine inside the test, with everything in memory. Its runtime and its images are
 * stand-ins: see core/crates/stand-ins. Build it first: `npm run build` in core/.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { CauldronClient, DockerClient, MessageConnection, type Channel, type Connection, type Message } from '@cauldron/api-client';

export interface TestEngine {
  docker: DockerClient;
  cauldron: CauldronClient;
  connection: Connection;
  /** Ends all containers and the engine. Without this, their timers keep the test process alive. */
  stop(): Promise<void>;
}

export async function startTestEngine({ cpus = 4, memory = 4 * 2 ** 30 } = {}): Promise<TestEngine> {
  const { WebEngine } = await loadEngine();
  const engine = await WebEngine.open(memoryStorage(), cpus, memory);
  const channel = channelTo(engine);
  const connection = new MessageConnection(channel);
  const docker = new DockerClient(connection);
  return {
    docker,
    cauldron: new CauldronClient(connection),
    connection,
    stop: async () => {
      for (const { Id } of await docker.containers.list({ all: true })) await docker.containers.remove(Id, { force: true }).catch(() => {});
      channel.close();
      engine.free();
    },
  };
}

// The part of core/dist/web/wci_core_web.d.ts that is used here. The file itself only exists after
// a build, and type checks should work without one.

interface EngineModule {
  default(options: { module_or_path: BufferSource }): Promise<unknown>;
  WebEngine: { open(storage: Storage, cpus: number, memory: number): Promise<WebEngine> };
}

interface WebEngine {
  connect(outlet: { send(message: string): void; sendData(id: number, data: Uint8Array): void }): EngineClient;
  free(): void;
}

interface EngineClient {
  receive(message: string): void;
  receiveData(id: number, data: Uint8Array): void;
  free(): void;
}

interface Storage {
  open(name: string, access: 'read' | 'write'): Promise<number>;
  close(store: number): void;
  read(store: number, position: number, buffer: Uint8Array): number;
  write(store: number, position: number, data: Uint8Array): void;
  size(store: number): number;
  resize(store: number, size: number): void;
  flush(store: number): void;
  delete(name: string): Promise<void>;
  list(): Promise<string[]>;
}

let loading: Promise<EngineModule> | undefined;

function loadEngine(): Promise<EngineModule> {
  return (loading ??= (async () => {
    const folder = new URL('../../core/dist/web/', import.meta.url);
    if (!existsSync(folder)) throw new Error('The engine is missing. Run in core/: npm run build');
    const module = (await import(new URL('wci_core_web.js', folder).href)) as EngineModule;
    await module.default({ module_or_path: await readFile(new URL('wci_core_web_bg.wasm', folder)) });
    return module;
  })());
}

/**
 * Messages arrive a little later in both directions, as they do from a worker. The engine must not be
 * called while it is still running itself.
 */
function channelTo(engine: WebEngine): Channel {
  let isOpen = true;
  const later = (action: () => void) => queueMicrotask(() => isOpen && action());
  const client = engine.connect({
    send: (text) => later(() => channel.onMessage(JSON.parse(text) as Message)),
    sendData: (id, data) => later(() => channel.onMessage({ type: 'data', id, data })),
  });
  const channel: Channel = {
    send: (message) =>
      later(() => {
        if (message.type === 'data') client.receiveData(message.id, message.data);
        else client.receive(JSON.stringify(message));
      }),
    close: () => {
      if (!isOpen) return;
      isOpen = false;
      client.free();
      channel.onClose();
    },
    onMessage: () => {},
    onClose: () => {},
  };
  return channel;
}

function memoryStorage(): Storage {
  const stores = new Map<string, { data: Uint8Array }>();
  const open = new Map<number, { data: Uint8Array }>();
  let next = 1;
  const at = (store: number) => {
    const found = open.get(store);
    if (!found) throw new Error(`Store ${store} is not open`);
    return found;
  };
  const resize = (store: { data: Uint8Array }, size: number) => {
    const data = new Uint8Array(size);
    data.set(store.data.subarray(0, size));
    store.data = data;
  };
  return {
    open: async (name, access) => {
      let store = stores.get(name);
      if (!store) {
        if (access === 'read') throw new Error(`There is no store with the name ${name}`);
        stores.set(name, (store = { data: new Uint8Array() }));
      }
      open.set(next, store);
      return next++;
    },
    close: (store) => void open.delete(store),
    read: (store, position, buffer) => {
      const part = at(store).data.subarray(position, position + buffer.byteLength);
      buffer.set(part);
      return part.byteLength;
    },
    write: (store, position, data) => {
      const target = at(store);
      if (target.data.byteLength < position + data.byteLength) resize(target, position + data.byteLength);
      target.data.set(data, position);
    },
    size: (store) => at(store).data.byteLength,
    resize: (store, size) => resize(at(store), size),
    flush: () => {},
    delete: async (name) => void stores.delete(name),
    list: async () => [...stores.keys()],
  };
}
