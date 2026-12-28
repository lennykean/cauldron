// What can be done with all ticked rows. It takes the place of the heads of the columns, so that no row moves.

import { messageOf } from '@cauldron/shared';
import { useState } from 'react';
import { useHost } from '../../host/host.ts';
import { isActive } from '../../model/ending.ts';
import { useEngine, useOperations } from '../../model/engine.ts';
import type { Entry } from '../../model/entries.ts';
import { lookInto, removeSeveral, resolveMany, wordsForSeveral, type Found, type Removed } from '../../model/removal.ts';
import { useCell } from '../../model/use-cell.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { Check } from '../../ui/field.tsx';
import { RemovalQuestion } from './remove-question.tsx';
import styles from './rows.module.css';
import { containersOf, isPickable, type Picks, type RowControl } from './use-picks.ts';

/** Its files can be the only copy of somebody's work. So it goes alone, on the page that shows what is lost. */
const isWorkedIn = ({ project }: Entry): boolean => !!project?.environment && !project.environment.runsOnly;
const reviewFiles = (name: string) => `Review file deletion for “${name}” in More → Remove…`;

interface PickedProps {
  /** All that can be seen. */
  entries: readonly Entry[];
  picks: Picks;
}

export function Picked({ entries, picks }: PickedProps) {
  const host = useHost();
  const engine = useEngine();
  const hasProjects = useCell(useOperations().supported);
  const [asked, setAsked] = useState<{ ids: string; all: { id: string; removed: Removed; found: Found }[] }>();
  const [isBusy, setBusy] = useState(false);
  const possible = entries.filter(isPickable);
  // Whatever the field has filtered out keeps its tick, but nothing happens to what nobody can see.
  const picked = possible.filter(({ id }) => picks.has(id));
  const ids = picked.map(({ id }) => id).join('\n');
  const running = picked.filter((entry) => containersOf(entry).some(isActive));
  const waiting = picked.filter((entry) => containersOf(entry).some((container) => !isActive(container)));
  const run = (what: Parameters<RowControl>[0], rows: readonly Entry[]) => {
    for (const { id } of rows) picks.controlOf(id)?.(what);
    picks.clear();
  };

  const alone = picked.find(isWorkedIn);
  const unknown = !hasProjects && picked.find(({ project }) => project && !project.environment);
  const whyNot = alone ? reviewFiles(alone.id) : unknown ? `Only Compose can remove ${unknown.id}` : undefined;
  const act = async (what: () => Promise<void>) => {
    setBusy(true);
    await what().catch((error) => host.do({ action: 'notify', kind: 'error', text: `Cannot remove them: ${messageOf(error)}` }));
    setBusy(false);
  };
  const removeAll = async (all: readonly { id: string; removed: Removed; found: Found }[], withData: boolean, wasAsked: boolean) => {
    setAsked(undefined);
    const { doneIds, refused } = await removeSeveral(engine, all, withData, wasAsked, (removed, error) =>
      host.do({ action: 'notify', kind: 'error', text: `Cannot remove ${removed.name}: ${messageOf(error)}` }),
    );
    if (refused.length > 0) {
      if (doneIds.length > 0) picks.set(doneIds, false);
      const left = new Set(refused.map(({ id }) => id));
      const nextIds = picked.filter(({ id }) => left.has(id)).map(({ id }) => id).join('\n');
      setAsked({ ids: nextIds, all: refused });
    } else {
      picks.clear();
    }
  };
  const remove = () =>
    act(async () => {
      const items = picked.map((entry) => ({
        id: entry.id,
        removed: (entry.project ? { name: entry.id, environment: entry.project.environment } : { name: entry.item.name, container: entry.item.container }) as Removed,
      }));
      const resolved = await resolveMany(engine, items.map(({ removed }) => removed));
      const resolvedItems = items.map((item, index) => ({ ...item, removed: resolved[index]! }));
      const workedIn = resolvedItems.find(({ removed: { environment } }) => environment && !environment.runsOnly);
      if (workedIn) {
        host.do({ action: 'notify', kind: 'error', text: reviewFiles(workedIn.id) });
        return;
      }
      const all = await Promise.all(resolvedItems.map(async (item) => ({ ...item, found: await lookInto(engine, item.removed) })));
      const { lost, ends, data, note } = wordsForSeveral(all.map(({ removed, found }) => [removed, found]));
      if (lost || ends || data || note) setAsked({ ids, all });
      else await removeAll(all, false, false);
    });

  const isWhole = picked.length === possible.length;
  return (
    <>
      <div role="toolbar" aria-label="Selected" className={classes(styles.cells, styles.heads, styles.picked)}>
        <Check checked={isWhole} mixed={!isWhole} aria-label="Select all" onChange={(isOn) => picks.set(possible.map(({ id }) => id), isOn)} />
        <span className={styles.count} role="status" data-cut>
          {picked.length} selected
        </span>
        <span className={styles.tools}>
          <Button small icon="stop" data-cut disabled={isBusy || running.length === 0} onClick={() => run('stop', running)}>
            Stop
          </Button>
          <Button small icon="start" data-cut disabled={isBusy || waiting.length === 0} onClick={() => run('start', waiting)}>
            Start
          </Button>
          <Button small icon="restart" data-cut disabled={isBusy || running.length === 0} onClick={() => run('restart', running)}>
            Restart
          </Button>
          <Button small icon="remove" data-cut disabled={isBusy || !!whyNot} tip={whyNot} aria-description={whyNot} onClick={() => void remove()}>
            Remove…
          </Button>
        </span>
        <IconButton icon="close" label="Select nothing" onClick={picks.clear} />
      </div>
      {/* It is about what had a tick when somebody asked. */}
      {asked?.ids === ids && !isBusy && (
        <RemovalQuestion
          words={wordsForSeveral(asked.all.map(({ removed, found }) => [removed, found]))}
          onCancel={() => setAsked(undefined)}
          onRemove={(withData) => void act(() => removeAll(asked.all, withData, true))}
        />
      )}
    </>
  );
}

/** At the left end of a row. It shows up when somebody points to the row, or when another one has a tick. */
export const Tick = ({ id, name, picks }: { id: string; name: string; picks: Picks }) => (
  <span className={styles.tick}>
    <Check checked={picks.has(id)} aria-label={`Select ${name}`} onChange={(isOn) => picks.set([id], isOn)} />
  </span>
);
