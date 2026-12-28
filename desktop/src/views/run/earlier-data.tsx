// Whether a project gets the data that an earlier one with its name has left. Both answers keep that data.

import type { EnvironmentSource, LeftData } from '@cauldron/api-client';
import type { ReactNode } from 'react';
import { listed } from '../../model/items.ts';
import { placeOf } from '../../model/project-page.ts';
import { isOneFile } from '../../model/stack.ts';
import styles from './stack.module.css';

interface EarlierDataProps {
  left: LeftData;
  uses: boolean;
  /** What it is called if it begins empty. */
  empty: string;
  onChoose(uses: boolean): void;
}

export function EarlierData({ left: { project, volumes, from, isSame }, uses, empty, onChoose }: EarlierDataProps) {
  const isMany = volumes.length > 1;
  return (
    <div className={styles.choices} role="radiogroup" aria-label="Earlier data">
      <p className={styles.soft}>
        {isMany ? 'Volumes' : 'Volume'} {listed(volumes.map(({ volume }) => `“${volume}”`))}, {originOf(from, isSame)}
      </p>
      <label>
        <input type="radio" name="earlier" checked={uses} onChange={() => onChoose(true)} />
        <span>
          Use it{project !== empty && `, as “${project}”`}
          {!isSame && <span className={styles.soft}>. This project can then read and change it</span>}
        </span>
      </label>
      <label>
        <input type="radio" name="earlier" checked={!uses} onChange={() => onChoose(false)} />
        <span>
          Start empty, as “{empty}”<span className={styles.soft}>. The earlier data is kept</span>
        </span>
      </label>
    </div>
  );
}

function originOf(from: EnvironmentSource | null, isSame: boolean): ReactNode {
  if (from && 'git' in from) {
    if (isSame) return 'from the same repository';
    return (
      <>
        from <strong>{placeOf(from.git)}</strong>
        {from.path && `, folder ${from.path}`}
        {from.branch && `, branch ${from.branch}`}
      </>
    );
  }
  if (isSame) return 'from the same files';
  if (from && 'folder' in from) return isOneFile(from.folder) ? 'from another version of this file' : `from other files in the folder “${from.folder}”`;
  return 'origin unknown';
}
