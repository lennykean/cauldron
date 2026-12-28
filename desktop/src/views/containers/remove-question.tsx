// The question before a container or a project goes, below its row. What it says is in model/removal.ts.

import { messageOf } from '@cauldron/shared';
import { useState, type ReactNode } from 'react';
import { useHost } from '../../host/host.ts';
import { useEngine } from '../../model/engine.ts';
import { afterRefusal, ENDS, lookInto, LOST, RemovalRefusedError, removeWhole, resolveRemoved, wordsForRemoval, type Found, type RemovalWords, type Removed } from '../../model/removal.ts';
import { Button } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { Check } from '../../ui/field.tsx';
import { SaveCopy } from '../space/save-copy.tsx';
import styles from './rows.module.css';

export interface Removal {
  /** Removes it at once if nothing would be lost. */
  ask(): void;
  /** Looks what would be lost, or removes it. */
  isBusy: boolean;
  question: ReactNode;
}

export function useRemoval(removed: Removed | undefined): Removal {
  const engine = useEngine();
  const host = useHost();
  const [isBusy, setBusy] = useState(false);
  const [asked, setAsked] = useState<{ removed: Removed; found: Found }>();
  const act = async (what: () => Promise<void>) => {
    setBusy(true);
    await what().catch((error) => host.do({ action: 'notify', kind: 'error', text: `Cannot remove ${removed!.name}: ${messageOf(error)}` }));
    setBusy(false);
  };
  const ask = () =>
    act(async () => {
      const resolved = await resolveRemoved(engine, removed!);
      if (resolved.environment && !resolved.environment.runsOnly) {
        host.do({ action: 'remove', kind: 'environment', id: resolved.name });
        return;
      }
      const found = await lookInto(engine, resolved);
      const { lost, ends, data, note } = wordsForRemoval(resolved, found);
      if (lost || ends || data || note) setAsked({ removed: resolved, found });
      else {
        try {
          await removeWhole(engine, resolved, found, false);
        } catch (error) {
          if (error instanceof RemovalRefusedError) setAsked({ removed: resolved, found: afterRefusal(found, error, false) });
          else throw error;
        }
      }
    });
  const answer = (current: { removed: Removed; found: Found }, withData: boolean) => {
    setAsked(undefined);
    void act(async () => {
      try {
        await removeWhole(engine, current.removed, current.found, withData);
      } catch (error) {
        if (error instanceof RemovalRefusedError) setAsked({ removed: current.removed, found: afterRefusal(current.found, error, true) });
        else throw error;
      }
    });
  };
  const current = removed && asked?.removed.name === removed.name ? asked : undefined;
  return {
    ask: () => void ask(),
    isBusy,
    question: current && !isBusy && <RemovalQuestion words={wordsForRemoval(current.removed, current.found)} removed={current.removed} onCancel={() => setAsked(undefined)} onRemove={(withData) => answer(current, withData)} />,
  };
}

interface QuestionProps {
  words: RemovalWords;
  /** If it is only one, somebody can save a copy of its files first. */
  removed?: Removed;
  onCancel(): void;
  onRemove(withData: boolean): void;
}

export function RemovalQuestion({ words: { title, about, lost, ends, data, note }, removed, onCancel, onRemove }: QuestionProps) {
  const [withData, setWithData] = useState(false);
  const files = removed?.environment?.volume;
  const caution = !!(lost || ends || note);
  return (
    <div className={classes(styles.below, styles.question)} role="alertdialog" aria-label={title} onKeyDown={({ key }) => key === 'Escape' && onCancel()}>
      <span>
        <strong>{title}</strong> {about}
      </span>
      {note && <p className={styles.problem}>{note}</p>}
      {lost && (
        <p className={styles.problem}>
          <strong>{LOST}</strong> {lost}
        </p>
      )}
      {ends && (
        <p>
          <strong>{ENDS}</strong> {ends}
        </p>
      )}
      {data && (
        <Check checked={withData} onChange={setWithData}>
          {data}
        </Check>
      )}
      <span className={styles.buttons}>
        {/* Whoever only presses Enter loses nothing. */}
        <Button look="solid" small onClick={() => onRemove(withData)} autoFocus={!caution}>
          Remove
        </Button>
        {lost && files && <SaveCopy things={[{ kind: 'volume', id: files, names: [removed!.name] }]} small />}
        <Button small onClick={onCancel} autoFocus={caution}>
          Cancel
        </Button>
      </span>
    </div>
  );
}
