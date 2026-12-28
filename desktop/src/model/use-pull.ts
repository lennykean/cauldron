import { messageOf } from '@cauldron/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useEngine } from './engine.ts';
import { runPull, Speed, withTag, type PullPicture } from './pull.ts';

export interface PullState {
  image: string;
  picture: PullPicture;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  error?: string;
  /** In bytes per second. */
  speed: number;
  /** In milliseconds. */
  took: number;
}

const NOTHING: PullPicture = { layers: [], received: 0, total: 0, progress: 0 };

/** One pull. It ends when the component goes away, as `docker pull` does with Ctrl+C. */
export function usePull() {
  const { docker } = useEngine();
  const [pull, setPull] = useState<PullState>();
  const running = useRef<AbortController>(undefined);
  useEffect(() => () => running.current?.abort(), []);

  const start = useCallback(
    async (wanted: string, platform?: string): Promise<boolean> => {
      running.current?.abort();
      const stopped = (running.current = new AbortController());
      const [begin, speed] = [performance.now(), new Speed()];
      const image = withTag(wanted.trim());
      const change = (news: Partial<PullState>) => {
        if (running.current === stopped) setPull((now) => ({ ...(now ?? { picture: NOTHING, status: 'running', speed: 0 }), ...news, image, took: performance.now() - begin }));
      };
      change({ picture: NOTHING, status: 'running', error: undefined, speed: 0 });
      try {
        await runPull(docker, image, { platform, signal: stopped.signal }, (picture) => {
          speed.add(performance.now(), picture.received);
          change({ picture, speed: speed.value });
        });
        change({ status: 'done' });
        return true;
      } catch (error) {
        change(stopped.signal.aborted ? { status: 'cancelled' } : { status: 'failed', error: messageOf(error) });
        return false;
      }
    },
    [docker],
  );
  const cancel = useCallback(() => running.current?.abort(), []);
  const forget = useCallback(() => {
    running.current?.abort();
    running.current = undefined;
    setPull(undefined);
  }, []);
  return { pull, start, cancel, forget };
}
