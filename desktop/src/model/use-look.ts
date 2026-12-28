// What an image says about itself, while somebody is still typing its name.

import { ApiError } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useEffect, useState } from 'react';
import { useEngine, useRuns } from './engine.ts';
import type { Look } from './offers.ts';

/** Whoever types on does not need an answer. Registries count the questions, too. */
const PAUSE = 400;

/** The last answer stays until there is a new one, and says for which image it is. */
export function useLook(image: string | undefined): Look | undefined {
  const { cauldron } = useEngine();
  const isSupported = useRuns()?.isSupported;
  const [found, setFound] = useState<Look>();
  useEffect(() => {
    if (!image || !isSupported) return;
    const stopped = new AbortController();
    const { signal } = stopped;
    const timer = setTimeout(() => {
      cauldron.runs.look(image, { signal }).then(
        (look) => setFound({ image, look }),
        (error) => signal.aborted || setFound({ image, ...(error instanceof ApiError && error.status === 404 ? { none: true } : { problem: messageOf(error) }) }),
      );
    }, PAUSE);
    return () => {
      clearTimeout(timer);
      stopped.abort();
    };
  }, [cauldron, image, isSupported]);
  return found;
}
