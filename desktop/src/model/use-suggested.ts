// The passwords that Cauldron has made up for containers that still wait for one. Somebody can have copied it already, so
// it stays the same when the list opens again.

import { createContext, useCallback, useContext, useEffect, useRef } from 'react';
import { madeUp } from './password.ts';
import type { Memory } from './use-memory.ts';

/** By the name of the container, and then by the variable. */
export type Suggested = Record<string, Record<string, string>>;

type Suggest = (container: string, variable: string) => string;

export const SuggestedContext = createContext<Suggest>(() => madeUp());
export const useSuggested = (): Suggest => useContext(SuggestedContext);

/** `waiting` are the names of the containers that have a question now, and undefined as long as nobody knows. */
export function useKeptSuggestions([remembered, remember]: Memory<{ suggested: Suggested }>, waiting: readonly string[] | undefined): Suggest {
  const all = useRef<Suggested>(remembered.suggested ?? {});
  const names = waiting?.join();
  useEffect(() => {
    if (names === undefined) return;
    const kept = Object.fromEntries(Object.entries(all.current).filter(([name]) => names.split(',').includes(name)));
    if (Object.keys(kept).length === Object.keys(all.current).length) return;
    all.current = kept;
    remember({ suggested: kept });
  }, [remember, names]);
  return useCallback(
    (container, variable) => {
      const known = all.current[container]?.[variable];
      if (known) return known;
      const value = madeUp();
      all.current = { ...all.current, [container]: { ...all.current[container], [variable]: value } };
      remember({ suggested: all.current });
      return value;
    },
    [remember],
  );
}
