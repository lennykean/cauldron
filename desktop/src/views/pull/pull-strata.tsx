import { useMemo } from 'react';
import { bytes } from '../../model/format.ts';
import type { LayerState, PullLayer } from '../../model/pull.ts';
import { Strata, type Stratum } from '../../ui/strata.tsx';
import styles from './pull.module.css';

const LOOK: Record<LayerState, Stratum['state']> = { waiting: 'empty', downloading: 'filling', downloaded: 'settling', extracting: 'settling', done: 'stone', there: 'stone' };
const WORDS: Record<LayerState, string> = { waiting: 'Waiting', downloading: '', downloaded: 'Downloaded', extracting: 'Unpacking', done: '', there: 'Already here' };

/** The layers of a pull, while they arrive. */
export function PullStrata({ layers }: { layers: PullLayer[] }) {
  const strata = useMemo(
    () =>
      layers.map(({ id, state, size, progress }): Stratum => ({
        id,
        size,
        state: LOOK[state],
        progress: state === 'downloaded' ? 0 : progress,
        content: (
          <div className={styles.layer} data-state={state}>
            <code>{id}</code>
            <span>{WORDS[state]}</span>
            <span className={styles.size}>{size === undefined ? '' : state === 'downloading' ? `${bytes(size * progress)} of ${bytes(size)}` : bytes(size)}</span>
          </div>
        ),
      })),
    [layers],
  );
  return <Strata layers={strata} label="Layers" />;
}
