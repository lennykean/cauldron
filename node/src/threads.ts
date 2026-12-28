// What a Node knows about its other threads. Each one is another worker with this script and a program of its own in the
// container. starter.ts starts and ends them, because this thread may sleep meanwhile.

import { environment } from './environment.ts';
import { doorHasMail, setMail } from './door.ts';
import { whenReady } from './loop.ts';
import { listenTo } from './natives.ts';
import { Office } from './office.ts';
import { writeAll } from './system.ts';

/** What a new thread gets in addition to `NodeStart`. */
export interface ThreadStart {
  memory: SharedArrayBuffer;
  /** Its record in there. */
  thread: number;
  id: number;
  name: string;
  /** The port to whoever has started it. */
  port: number;
  /** All its variables. */
  env: string[];
  options: Record<string, unknown>;
  execArgv: string[];
  /** The process that all threads are, for the program. */
  pid: number;
  folder: string;
  /** Where programs ask for another Node, see starter.ts. */
  nodeSocket: string;
  limits: Float64Array;
  isInternal: boolean;
}

/** To starter.ts. */
export type ToStarter =
  | { type: 'office'; memory: SharedArrayBuffer }
  | { type: 'object'; key: number; value: unknown }
  | { type: 'drop'; keys: number[] }
  | { type: 'start'; start: ThreadStart }
  | { type: 'stop'; thread: number };

/** From there. */
export type FromStarter =
  | { type: 'object'; key: number; value: unknown }
  | { type: 'drop'; keys: number[] }
  /** What a thread writes past `process.stdout`, such as why it ends in the middle of its start. */
  | { type: 'text'; text: string }
  | { type: 'ended'; thread: number; status: number; problem?: string };

let starter: MessagePort | undefined;
let office: Office | undefined;
/** Told when something may have changed at a port. */
const listeners: (() => void)[] = [];
export const onMail = (listener: () => void): void => void listeners.push(listener);

/** Objects that are not bytes, until the messages with their numbers have been read. */
const objects = new Map<number, unknown>();
const ends = new Map<number, (status: number, problem?: string) => void>();

const tell = (message: ToStarter): void => starter!.postMessage(message);
const callListeners = (): void => listeners.forEach((listener) => listener());

export function setStarter(port: MessagePort): void {
  starter = port;
  listenTo(port, 'message', ({ data }: MessageEvent<FromStarter>) => {
    if (data.type === 'object') {
      objects.set(data.key, data.value);
      callListeners();
    } else if (data.type === 'drop') {
      for (const key of data.keys) objects.delete(key);
    } else if (data.type === 'text') {
      writeAll(2, data.text);
    } else {
      const end = ends.get(data.thread);
      ends.delete(data.thread);
      if (end) whenReady(() => end(data.status, data.problem));
    }
  });
  port.start();
}

function use(made: Office): Office {
  office = made;
  setMail(made.mail);
  return made;
}

/** The memory for messages. It is there as soon as there is a second thread. */
export const currentOffice = (): Office | undefined => office;
export function openOffice(): Office {
  if (office) return office;
  const made = new Office();
  made.thread = made.addThread().thread;
  tell({ type: 'office', memory: made.memory });
  return use(made);
}

/** For a thread that is not the first one. */
export function joinOffice({ memory, thread }: ThreadStart): void {
  const made = new Office(memory);
  made.thread = thread;
  use(made);
}

/** Called in each round of the loop. */
export function lookForMail(): void {
  if (office && doorHasMail() && office.takeMail()) callListeners();
}

/** Makes an object known to all threads, and returns its number. */
export function shareObject(value: unknown): number {
  const key = openOffice().newKey();
  tell({ type: 'object', key, value });
  objects.set(key, value);
  return key;
}
export const hasObjects = (keys: number[]): boolean => keys.every((key) => objects.has(key));
export function takeObjects(keys: number[]): unknown[] {
  const values = keys.map((key) => objects.get(key));
  if (keys.length) {
    for (const key of keys) objects.delete(key);
    tell({ type: 'drop', keys });
  }
  return values;
}

export function startThread(start: ThreadStart, whenEnded: (status: number, problem?: string) => void): void {
  ends.set(start.thread, whenEnded);
  tell({ type: 'start', start });
}
export const stopThread = (thread: number): void => tell({ type: 'stop', thread });

export const canStartThreads = (): boolean => starter !== undefined;
/** This thread, unless it is the first one. */
export const ownStart = (): ThreadStart | undefined => environment.thread as ThreadStart | undefined;
