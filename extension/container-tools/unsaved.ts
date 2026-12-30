// What is not saved, in all windows that work in the same place. A window only knows about itself, so they ask each other.
// The browser tells which ones there are, because each of them holds a lock as long as it is there.

import { NOTHING_UNSAVED, type Unsaved, type WorkPlace } from '../shared/src/ending.ts';

interface Asks {
  asks: string;
  place: string;
  /** First, everything is saved that can be. */
  save: boolean;
  /** A name alone cannot tell an older window that it owns the files to save. */
  container?: { id?: string; save: boolean };
}

interface Answers {
  answers: string;
  files: string[];
}

const CHANNEL = 'cauldron-unsaved';
/** In milliseconds. A window that waits for a large file needs longer to save it than to say what is there. */
const PATIENCE = { look: 2000, save: 10_000 };

const BY_ID = 'window in container ID ';
const byName = ({ name, isEnvironment }: WorkPlace): string => `window in ${isEnvironment ? 'environment' : 'container'} ${name}`;

/** Returns a function to update the name used by older callers after a rename. */
export function answerForUnsaved(place: WorkPlace, look: (save: boolean) => Promise<string[]>): () => void {
  const id = place.isEnvironment ? undefined : place.container;
  if (id) void navigator.locks.request(BY_ID + id, { mode: 'shared' }, () => new Promise<never>(() => {}));
  let name = '';
  let release: (() => void) | undefined;
  const update = () => {
    const next = byName(place);
    if (name === next) return;
    name = next;
    const lock = Promise.withResolvers<void>();
    void navigator.locks.request(name, { mode: 'shared' }, () => lock.promise);
    release?.();
    release = lock.resolve;
  };
  update();
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = async ({ data }: MessageEvent<Asks | Answers>) => {
    if (!('asks' in data)) return;
    const request = id ? data.container : undefined;
    if (request?.id ? request.id !== id : data.place !== name) return;
    // Without an answer, it counts as one that nobody knows about.
    const files = await look(request?.save ?? data.save).catch(() => undefined);
    if (files) channel.postMessage({ answers: data.asks, files } satisfies Answers);
  };
  return update;
}

/** Asks all windows there, also this one. */
export async function askForUnsaved(place: WorkPlace | undefined, save = false): Promise<Unsaved> {
  if (!place) return NOTHING_UNSAVED;
  const { held = [] } = await navigator.locks.query();
  const name = byName(place);
  const container = place.isEnvironment ? undefined : { id: place.container, save };
  const named = held.filter((lock) => lock.name === name);
  let windows = named.length;
  if (container?.id) {
    // Count each editor once, even when it also answers older callers by name.
    const known = held.filter((lock) => lock.name?.startsWith(BY_ID));
    const clients = new Set(known.map((lock) => lock.clientId));
    windows = known.filter((lock) => lock.name === BY_ID + container.id).length
      + named.filter((lock) => !clients.has(lock.clientId)).length;
  }
  if (windows === 0) return NOTHING_UNSAVED;
  const asks = crypto.randomUUID();
  const channel = new BroadcastChannel(CHANNEL);
  const answers: string[][] = [];
  await new Promise<void>((resolve) => {
    setTimeout(resolve, save ? PATIENCE.save : PATIENCE.look);
    channel.onmessage = ({ data }: MessageEvent<Asks | Answers>) => {
      if (!('answers' in data) || data.answers !== asks) return;
      answers.push(data.files);
      if (answers.length === windows) resolve();
    };
    // An older editor may still hold a reused name. It can report changes, but must never save them for another container.
    channel.postMessage({ asks, place: name, save: !container && save, container } satisfies Asks);
  });
  channel.close();
  return { windows, silent: windows - answers.length, files: [...new Set(answers.flat())].sort() };
}
