// The page of run.ts: a container with the engine, and next to it our Node in a worker, in a frame that may do nothing
// else. Only the door leads from there into the container.

import { CauldronClient, DockerClient, MessageConnection, messagePortChannel } from '../../../extension/api-client/src/index.ts';
import { Cauldron } from '../../web/cauldron.ts';
import { startProgram } from '../../../extension/container-tools/src/programs.ts';
import { serveDoors } from '../../../extension/container-tools/door/door.ts';
import type { NodeStart } from '../../../node/src/start.ts';

const PROGRAM = '/opt/cauldron/libexec/calls';
const NODE = '/opt/cauldron/libexec/node';
let docker: DockerClient;
let cauldron: CauldronClient;
/** The one that everything below uses, and all by their images. */
let container: string;
const containers = new Map<string, string>();
/** Those of the last worker. */
let endDoors = () => {};

const load = async (path: string) => new Uint8Array(await (await fetch(path)).arrayBuffer());

async function run(command: string[], input?: Uint8Array): Promise<{ output: string; code: number }> {
  const { Id: id } = await docker.exec.create(container, { Cmd: command, AttachStdin: Boolean(input), AttachStdout: true, AttachStderr: true });
  const session = await docker.exec.start(id);
  const writer = session.input.getWriter();
  void (input ? writer.write(input).then(() => writer.close()) : writer.close()).catch(() => {});
  const decoder = new TextDecoder();
  let output = '';
  for await (const { data } of session.output) output += decoder.decode(data, { stream: true });
  return { output, code: (await docker.exec.inspect(id)).ExitCode ?? 0 };
}

async function begin(images: string[], files: string[]): Promise<void> {
  const engine = Cauldron.open({ folder: 'cauldron', base: new URL('machine/', location.href).href, parts: 'machine', bridge: new URL('/bridge', location.href).href });
  const connection = new MessageConnection(messagePortChannel((await engine.connect()).port));
  docker = new DockerClient(connection);
  cauldron = new CauldronClient(connection);
  for (const image of images.toReversed()) await addContainer(image, files);
}

async function use(image: string): Promise<void> {
  container = containers.get(image)!;
}

async function addContainer(image: string, files: string[]): Promise<void> {
  for await (const _ of await docker.images.pull(image));
  ({ Id: container } = await docker.containers.create({ Image: image, Cmd: ['sleep', '100000'], WorkingDir: '/' }));
  containers.set(image, container);
  await docker.containers.start(container);
  await run(['sh', '-c', `mkdir -p /tests $(dirname ${PROGRAM}) && cat > ${PROGRAM} && chmod +x ${PROGRAM} && ln -s calls ${NODE}`], await load('tools.wasm'));
  for (const file of files) await run(['sh', '-c', `cat > /tests/${file}`], await load(`tests/${file}`));
}

/** Puts a file of this page into the container, at the same place. */
const give = async (path: string) => run(['sh', '-c', `mkdir -p "$(dirname ${path})" && cat > ${path}`], await load(`.${path}`));

/** The door of the editor, with a program of this container. */
function openDoors(program = PROGRAM): MessagePort {
  const { port1, port2 } = new MessageChannel();
  endDoors = serveDoors(port1, async () => startProgram(docker, cauldron, { container, command: [program], folder: '/' }));
  return port2;
}

/** The same, but what the first Node and all others say to their programs takes longer than anything else. */
function openSlowDoors(): MessagePort {
  const doors = openDoors();
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = ({ ports: [input, output, errors] }) => {
    const slow = new MessageChannel();
    input!.onmessage = ({ data }) => void setTimeout(() => slow.port1.postMessage(data), 20);
    slow.port1.onmessage = ({ data }) => input!.postMessage(data);
    doors.postMessage(null, [slow.port2, output!, errors!]);
  };
  return port2;
}

interface Outcome {
  /** Both outputs of the program, and what has gone wrong. */
  output: string;
  code: number;
  milliseconds: number;
}

let script: Promise<Blob> | undefined;

/**
 * Runs a script with our Node. `before` runs in the worker first, as what the page brings along. `policy` is what the
 * frame may reach.
 */
async function play(args: string[], patience: number, doors: MessagePort | null = openDoors(), env: Record<string, string> = {}, before = '', policy = ''): Promise<Outcome> {
  const started = performance.now();
  let output = '';
  const code = await (script ??= fetch('node-24.js').then((answer) => answer.blob()));
  const texts = new MessageChannel();
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.allow = 'cross-origin-isolated';
  frame.srcdoc = `${policy && `<meta http-equiv="Content-Security-Policy" content="${policy}">`}<script>onmessage = ({ data: { before, code, start }, ports }) => {
    const worker = new Worker(URL.createObjectURL(new Blob([before, code, ';onmessage = ({ data }) => startNode(data);'], { type: 'text/javascript' })), { name: 'node' });
    worker.onmessage = ({ data }) => parent.postMessage(data, '*');
    worker.onerror = ({ message }) => parent.postMessage({ type: 'failed', problem: message }, '*');
    worker.postMessage(start, ports);
  }</script>`;
  document.body.append(frame);
  await new Promise((done) => (frame.onload = done));
  const start: NodeStart = { doors: doors ?? undefined, texts: texts.port2, args: ['node', ...args], execPath: NODE, env: { NO_COLOR: '1', ...env } };
  texts.port1.onmessage = ({ data }) => (output += data);
  const ended = new Promise<number>((done) => {
    addEventListener('message', ({ source, data }) => {
      if (source !== frame.contentWindow) return;
      if (data.type === 'says') return void (output += `${data.text}\n`);
      if (data.type === 'failed') output += data.problem;
      done(data.type === 'exit' ? data.status : -1);
    });
    setTimeout(() => done(-2), patience);
  });
  frame.contentWindow!.postMessage({ before, code, start }, '*', [...(doors ? [doors] : []), texts.port2]);
  const status = await ended;
  const milliseconds = performance.now() - started;
  // What the program has written last may still be on its way.
  await new Promise((done) => setTimeout(done, 100));
  frame.remove();
  endDoors();
  return { output, code: status, milliseconds };
}

// --- Programs that are not ours ---------------------------------------------------------------------------------

const frameOf = (kind: number, ...parts: Uint8Array[]): Uint8Array => {
  const length = 4 + parts.reduce((sum, part) => sum + part.length, 0);
  const all = new Uint8Array(4 + length);
  new DataView(all.buffer).setUint32(0, length, true);
  new DataView(all.buffer).setUint32(4, kind, true);
  let at = 8;
  for (const part of parts) all.set(part, (at += part.length) - part.length);
  return all;
};
const numbers = (...values: number[]): Uint8Array => new Uint8Array(new BigInt64Array(values.map(BigInt)).buffer);
const HELLO = frameOf(1, new Uint8Array(new Uint32Array([4096, 1 << 20]).buffer));
const noise = (size: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(size));

/** How often the program has asked for `statx`. */
let stats = 0;
/** The number of the call is behind the length and the kind. */
const numberOf = (call: Uint8Array): number => new DataView(call.buffer, call.byteOffset).getUint32(8, true);
const isStat = (call: Uint8Array): boolean => numberOf(call) === 291;

/** Programs that somebody else could put in the place of ours. Each one gets a frame, or undefined at the start. */
const LIARS: Record<string, (send: (data: Uint8Array) => void, end: () => void, call?: Uint8Array) => void> = {
  'says nothing and ends': (_, end, call) => call || end(),
  'talks nonsense': (send, _, call) => call || send(noise(65536)),
  'begins well and then talks nonsense': (send, _, call) => send(call ? noise(100) : HELLO),
  'announces more than there can be': (send, _, call) => send(call ? new Uint8Array([255, 255, 255, 127, 2, 0, 0, 0]) : HELLO),
  'always has no error': (send, _, call) => send(call ? frameOf(2, numbers(0)) : HELLO),
  'always has read a lot': (send, _, call) => send(call ? frameOf(2, numbers(2 ** 40), noise(1000)) : HELLO),
  'always answers -1': (send, _, call) => send(call ? frameOf(2, numbers(-1)) : HELLO),
  'is always interrupted': (send, _, call) => send(call ? frameOf(2, numbers(-4)) : HELLO),
  'answers with half a number': (send, _, call) => send(call ? frameOf(2, new Uint8Array(3)) : HELLO),
  'answers twice': (send, _, call) => {
    send(call ? frameOf(2, numbers(5)) : HELLO);
    if (call) send(frameOf(2, numbers(5)));
  },
  'invents events': (send, _, call) => {
    send(call ? frameOf(3, noise(4096)) : HELLO);
    // Every file ends at once. One that goes on for ever is not wrong: Node would read it for ever, too.
    if (call) send(frameOf(2, numbers(numberOf(call) === 63 ? 0 : 3)));
  },
  'ends in the middle': (send, end, call) => (call ? end() : send(HELLO)),
  'has a wrong answer among good ones': (send, _, call) => {
    if (!call) stats = 0;
    const asksForFile = call && isStat(call);
    send(call ? frameOf(2, numbers(asksForFile && ++stats === 3 ? -5000 : 0), new Uint8Array(asksForFile ? 256 : 0)) : HELLO);
  },
  'shows no file': (send, _, call) => send(call ? frameOf(2, numbers(isStat(call) ? -1 : 0)) : HELLO),
};

/** Doors with another program behind them. */
function openLiar(name: string): MessagePort {
  const { port1, port2 } = new MessageChannel();
  endDoors = serveDoors(port1, async () => {
    const { promise: ended, resolve } = Promise.withResolvers<{ code: number; signal: null }>();
    let out!: ReadableStreamDefaultController<Uint8Array>;
    let err!: ReadableStreamDefaultController<Uint8Array>;
    let isOver = false;
    const stdout = new ReadableStream<Uint8Array>({ start: (controller) => void (out = controller) });
    const stderr = new ReadableStream<Uint8Array>({ start: (controller) => void (err = controller) });
    const end = () => {
      if (isOver) return;
      isOver = true;
      out.close();
      err.close();
      resolve({ code: 0, signal: null });
    };
    const send = (data: Uint8Array) => { if (!isOver) out.enqueue(data); };
    LIARS[name]!(send, end);
    // Several calls can come in one piece.
    const stdin = new WritableStream<Uint8Array>({
      write(data) {
        const lengths = new DataView(data.buffer, data.byteOffset, data.length);
        for (let at = 0; at < data.length; at += 4 + lengths.getUint32(at, true)) LIARS[name]!(send, end, data.subarray(at, at + 4 + lengths.getUint32(at, true)));
      },
      close: end,
    });
    return { stdin, stdout, stderr, ended, pid: Promise.resolve(0), kill: end };
  });
  return port2;
}

/** No liar may keep the worker busy for ever. */
const lie = (name: string, file: string, patience: number): Promise<Outcome> => play([file], patience, openLiar(name));

/** The same for five requests at once. They tell the page what they get, because the liar would not pass it on. */
const lieToFive = (name: string): Promise<Outcome> => play([], 8000, openLiar(name), {}, `const say = postMessage.bind(self);
globalThis.cauldronProgram = { file: '/five.js', run(exports, require) {
  const { stat } = require('fs');
  for (let index = 0; index < 5; index++) stat('/' + index, (error) => say({ type: 'says', text: index + ' ' + (error?.code ?? 'is there') }));
} };`);

/** What `ps` still shows of these commands. */
async function left(pattern: string): Promise<string> {
  return (await run(['sh', '-c', `ps -o args | grep -E '${pattern}' | grep -v grep; true`])).output;
}

/** Turns cauldron-bridge on or off, and waits until it is. Returns what containers could not do since the page was opened. */
async function setBridge(isOn: boolean): Promise<unknown[]> {
  await cauldron.network.useBridge(isOn ? {} : null);
  for await (const { bridge, refused } of await cauldron.network.follow()) if (isOn ? bridge?.status === 'on' : !bridge) return refused;
  throw new Error('The engine says no more about its network');
}

/** Runs code where there is no container, and so no file for it either. */
const nowhere = (code: string): Promise<Outcome> =>
  play([], 20_000, null, {}, `globalThis.cauldronProgram = { file: '/nowhere.js', run(exports, require) { ${code} } };`);

Object.assign(globalThis, { nowhere, begin, use, give, play, run, setBridge, lie, lieToFive, left, liars: Object.keys(LIARS), openSlowDoors, openMissing: () => openDoors('/opt/nothing') });
