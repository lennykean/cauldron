// How much each image of a list loads, if it is not here yet.

import { useEffect, useState } from 'react';
import { useEngine, useRuns } from './engine.ts';

/** By the name of the image. One that nobody can ask about is not there. */
export function useSizes(images: readonly string[]): ReadonlyMap<string, { isHere: boolean; download: number }> {
  const { cauldron } = useEngine();
  const isSupported = useRuns()?.isSupported;
  const [sizes, setSizes] = useState<ReadonlyMap<string, { isHere: boolean; download: number }>>(new Map());
  const wanted = [...new Set(images)].join(' ');
  useEffect(() => {
    if (!isSupported || !wanted) return;
    const stopped = new AbortController();
    for (const image of wanted.split(' ')) {
      cauldron.runs.look(image, { signal: stopped.signal }).then(
        ({ isHere, download }) => setSizes((all) => new Map(all).set(image, { isHere, download })),
        () => {},
      );
    }
    return () => stopped.abort();
  }, [cauldron, isSupported, wanted]);
  return sizes;
}
