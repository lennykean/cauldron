/// <reference lib="webworker" />
// Stands in for the machine's thread. Its published ports lead to real servers on this PC, through
// the WebSocket server in ../rig.ts.
import { NetworkError, type Duplex } from '../../../machine/src/gossamer.ts';
import { Previews } from '../../../machine/src/previews.ts';

/** Chrome's WebSocket with streams, so that a slow page makes the server wait. */
declare const WebSocketStream: new (url: string) => {
  opened: Promise<{ readable: ReadableStream<ArrayBuffer>; writable: WritableStream<Uint8Array> }>;
  closed: Promise<unknown>;
  close(): void;
};

let relay = '';
let published: Record<number, number> = {};
/** Whose they are. What is missing belongs to no project. */
let projects: Record<number, string> = {};

const previews = new Previews({
  ports: () => Object.keys(published).map(Number),
  connect: (port) => (port in published ? connect(published[port]!) : null),
  // The engine decides this for the real machine.
  refusal: async (from, port) => {
    const [owner, asker] = [projects[port], from && ('port' in from ? projects[from.port] : from.view)];
    if (!owner || owner === asker) return null;
    return { message: `${asker ?? 'Somebody'} asked for port ${port}, which belongs to ${owner}.`, advice: 'Only <Access> can allow it.' };
  },
});

async function connect(port: number): Promise<Duplex> {
  const socket = new WebSocketStream(`${relay}/${port}`);
  const closed = socket.closed.then(() => {}, () => {});
  const { readable, writable } = await socket.opened.catch(() => {
    throw new NetworkError('ECONNREFUSED');
  });
  const broken = () => new NetworkError('ECONNRESET');
  const bytes = new TransformStream<ArrayBuffer, Uint8Array>({ transform: (data, controller) => controller.enqueue(new Uint8Array(data)) });
  readable.pipeTo(bytes.writable).catch(() => {});
  const writer = writable.getWriter();
  writer.closed.catch(() => {});
  return {
    readable: bytes.readable,
    writable: new WritableStream({
      write: (data) => writer.write(data).catch(() => Promise.reject(broken())),
      // A WebSocket cannot end in one direction. No test needs that.
      close: () => socket.close(),
    }),
    closed,
    reset: () => socket.close(),
  };
}

self.onmessage = ({ data }) => {
  if (data.relay) relay = data.relay;
  if (data.published) {
    published = data.published;
    projects = data.projects;
    previews.portsChanged();
  }
  if (data.channel) previews.serve(data.channel, data.place);
};
