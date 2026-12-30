// Images whose names or descriptions have a word, from Docker Hub if the engine can ask it.

import { isUnsupported, type FoundImage } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useEffect, useRef, useState } from 'react';
import { useEngine, useOutside } from './engine.ts';
import { bestFirst, popular, searchKnown } from './known-images.ts';

const PAUSE = 220;
/** The good ones can be far down. */
const ASKED_FOR = 100;
const SHOWN = 25;

interface Answer {
  found: FoundImage[];
  problem?: string;
  /** Not from Docker Hub. */
  isLocal?: boolean;
}

export function useSearch(text = ''): Answer & { searching: boolean } {
  const { docker } = useEngine();
  const canPull = useOutside()?.canPull;
  // A tag does not change what one searches for.
  const term = text.trim().replace(/[:@][^/]*$/, '');
  const [answer, setAnswer] = useState<Answer & { term: string }>({ term: '', found: popular });
  const cannotSearch = useRef(false);
  useEffect(() => {
    const suggest = () => setAnswer({ term, found: searchKnown(term), isLocal: true });
    if (!term) return setAnswer({ term, found: popular });
    if (canPull === false || cannotSearch.current) return suggest();
    const stopped = new AbortController();
    const timer = setTimeout(() => {
      docker.images.search(term, { limit: ASKED_FOR, signal: stopped.signal }).then(
        (found) => setAnswer({ term, found: bestFirst(found, term).slice(0, SHOWN) }),
        (error) => {
          if (stopped.signal.aborted) return;
          cannotSearch.current = isUnsupported(error);
          if (cannotSearch.current) suggest();
          else setAnswer({ term, found: [], problem: messageOf(error) || 'Search failed.' });
        },
      );
    }, PAUSE);
    return () => {
      clearTimeout(timer);
      stopped.abort();
    };
  }, [docker, term, canPull]);
  // The old results stay until the new ones are there, so that nothing flickers.
  return { ...answer, searching: answer.term !== term };
}
