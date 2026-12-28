// Passwords that nobody has chosen, in the form for a container. A database keeps its first one. So whoever types the
// name of a volume with data in it gets the one of this data, or reads that Cauldron does not know it.

import type { CauldronClient } from '@cauldron/api-client';
import { useEffect, useRef, useState } from 'react';
import { useEngine } from './engine.ts';
import { isPassword, madeUp } from './password.ts';
import type { Pair, RunOptions } from './run-options.ts';
import type { Plan } from './run-plan.ts';

type Values = Readonly<Record<string, string>>;

export interface MadeUp {
  /** The variables of a plan. From now on, those with a made-up value go along with the volumes. */
  offer(plan: Plan): Pair[];
  /** The names of those with a value that is new. */
  namesIn(environment: readonly Pair[]): string[];
  /** What to say behind a variable. */
  about(name: string): string | undefined;
}

export function useMadeUp({ volumes: mounts }: Pick<RunOptions, 'volumes'>, volumes: readonly string[], setOptions: (change: (now: RunOptions) => RunOptions) => void): MadeUp {
  const { cauldron } = useEngine();
  /** For data that is new. */
  const fresh = useRef<Values>({});
  /** What is in the fields, unless somebody has typed something else. */
  const offered = useRef<Values>({});
  const [older, setOlder] = useState<{ volume: string; kept: Values }>();
  const sources = mounts.map(({ source }) => source).filter((source) => volumes.includes(source)).join('\n');

  useEffect(() => {
    if (Object.keys(fresh.current).length === 0) return;
    const isLate = { now: false };
    void (async () => {
      const volume = await firstWithData(cauldron, sources.split('\n').filter(Boolean));
      const kept: Values = volume === undefined ? {} : ((await cauldron.keptPasswords().catch(() => ({}) as Record<string, Values>))[volume] ?? {});
      if (isLate.now) return;
      const before = offered.current;
      const next = Object.fromEntries(Object.entries(fresh.current).map(([name, value]) => [name, volume === undefined ? value : (kept[name] ?? '')]));
      offered.current = next;
      setOlder(volume === undefined ? undefined : { volume, kept });
      const change = (pair: Pair) => (pair.name in next && pair.value === before[pair.name] ? { ...pair, value: next[pair.name]! } : pair);
      setOptions((now) => (now.environment.every((pair) => change(pair).value === pair.value) ? now : { ...now, environment: now.environment.map(change) }));
    })();
    return () => void (isLate.now = true);
  }, [cauldron, sources, setOptions]);

  return {
    offer({ options: { environment }, asks }) {
      const passwords = [...environment.map(({ name }) => name), ...asks.filter(isPassword)];
      fresh.current = Object.fromEntries(passwords.map((name) => [name, madeUp()]));
      offered.current = { ...fresh.current, ...Object.fromEntries(environment.map(({ name, value }) => [name, value])) };
      return [...environment, ...asks.map((name) => ({ name, value: offered.current[name] ?? '' }))];
    },
    namesIn: (environment) => environment.filter(({ name, value }) => value && fresh.current[name] === value).map(({ name }) => name),
    about: (name) => older && name in fresh.current ? (older.kept[name] ? `password of ${older.volume}` : `${older.volume} needs its old password`) : undefined,
  };
}

/** One that nobody can look into may have some. */
async function firstWithData(cauldron: CauldronClient, volumes: readonly string[]): Promise<string | undefined> {
  for (const volume of volumes) {
    const isEmpty = await cauldron.files.list({ volume }, '/').then((files) => files.length === 0, () => false);
    if (!isEmpty) return volume;
  }
  return undefined;
}
