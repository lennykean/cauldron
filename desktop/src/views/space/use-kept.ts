import type { FileEntry, Kept, KeptThing, MachineSpace } from '@cauldron/api-client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useEngine, useLists } from '../../model/engine.ts';
import { when } from '../../model/format.ts';
import { listed } from '../../model/items.ts';
import type { Row } from '../../model/space.ts';

/** Programs write all the time, and somebody who reads the numbers does not want to see that. */
const LOOK_EVERY = 10_000;
/** Something has changed, and often more follows. */
const SETTLED_AFTER = 400;

export interface Counted {
  kept: Kept;
  /** Nothing if nobody has measured it yet. */
  disk: MachineSpace | undefined;
  at: number;
}

/** What is kept now. After an error, the last numbers stay. */
export function useKept(): { counted: Counted | undefined; hasFailed: boolean; look(): Promise<Counted | undefined> } {
  const { cauldron } = useEngine();
  const { containers, images, volumes } = useLists();
  const [counted, setCounted] = useState<Counted>();
  const [hasFailed, setFailed] = useState(false);
  const newest = useRef(0);
  /** The turn that the page shows. A newer one may still be counting, but whoever has freed something wants to see that now. */
  const shown = useRef(0);

  const look = useCallback(async () => {
    const turn = ++newest.current;
    try {
      const [kept, disk] = await Promise.all([cauldron.kept(), cauldron.machine().then(({ space }) => space ?? undefined, () => undefined)]);
      const next: Counted = { kept, disk, at: Date.now() };
      if (turn < shown.current) return next;
      shown.current = turn;
      setCounted(next);
      setFailed(false);
      return next;
    } catch {
      if (turn === newest.current) setFailed(true);
      return undefined;
    }
  }, [cauldron]);

  useEffect(() => {
    const first = setTimeout(look, SETTLED_AFTER);
    const timer = setInterval(() => document.visibilityState === 'visible' && void look(), LOOK_EVERY);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [look, containers, images, volumes]);
  return { counted, hasFailed, look };
}

/** What somebody would find in it. */
export interface Inside {
  isEmpty: boolean;
  text: string;
  /** When something has last changed. */
  changed?: string;
}

/** Looks into each volume and each container that nobody uses, and again when somebody has used it since. */
export function useInsides(things: readonly KeptThing[]): ReadonlyMap<string, Inside> {
  const { cauldron, docker } = useEngine();
  const [insides, setInsides] = useState<ReadonlyMap<string, Inside>>(new Map());
  const begun = useRef(new Set<string>());
  useEffect(() => {
    const isGone = { now: false };
    const wanted = things.filter((thing) => (thing.kind === 'volume' || thing.kind === 'container') && !begun.current.has(keyOf(thing)));
    const lookAt = async ({ kind, id }: KeptThing) => {
      if (kind === 'volume') return ofVolume(await cauldron.files.list({ volume: id }, '/'));
      return ofContainer((await docker.containers.changes(id)).map(({ Path }) => Path));
    };
    void (async () => {
      for (const thing of wanted) {
        if (isGone.now) return;
        begun.current.add(keyOf(thing));
        // Without an answer, the row says less.
        const inside = await lookAt(thing).catch(() => undefined);
        if (inside) setInsides((known) => new Map(known).set(thing.id, inside));
      }
    })();
    return () => void (isGone.now = true);
  }, [cauldron, docker, things]);
  return insides;
}

const keyOf = ({ id, lastUsed }: KeptThing): string => `${id} ${lastUsed}`;

const NAMES = 3;

function ofVolume(entries: readonly FileEntry[]): Inside {
  const names = entries.map(({ name }) => name);
  const changed = Math.max(0, ...entries.map(({ modified }) => modified));
  return { isEmpty: names.length === 0, text: some(names), ...(names.length > 0 && { changed: `Changed ${when(changed)}` }) };
}

/** Docker also names the folders above a file. */
function ofContainer(paths: readonly string[]): Inside {
  const files = paths.filter((path) => !paths.some((other) => other.startsWith(`${path}/`)));
  return { isEmpty: files.length === 0, text: files.length === 0 ? 'unchanged' : some(files) };
}

const some = (names: readonly string[]): string => listed(names.length > NAMES + 1 ? [...names.slice(0, NAMES), `${names.length - NAMES} more`] : names);

/** Only for what nothing can bring back. */
export const insideOf = (insides: ReadonlyMap<string, Inside>, { returns, things }: Row): Inside | undefined => (returns === 'never' && things.length === 1 ? insides.get(things[0]!.id) : undefined);
