import type { ContainerDetails } from '@cauldron/api-client';
import { attachList } from '@cauldron/shared';
import { useProjects } from '../../model/engine.ts';
import { childrenOf, type Entry } from '../../model/entries.ts';
import { isUnderWay, type Item, type Project } from '../../model/items.ts';
import type { Around } from '../../model/run-plan.ts';
import { useNow } from '../../model/use-now.ts';
import { classes } from '../../ui/classes.ts';
import { ContainerRow } from './container-row.tsx';
import { GroupRow } from './group-row.tsx';
import { Picked } from './picked.tsx';
import { ProjectRow } from './project-row.tsx';
import { Below } from './row-below.tsx';
import { rowId } from './row.tsx';
import { SingleRow } from './single-row.tsx';
import styles from './rows.module.css';
import { useHelp } from './use-help.ts';
import type { SortBy } from './use-order.ts';
import { isPickable, type Picks } from './use-picks.ts';
import type { Unfolded } from './use-unfolded.ts';

interface ListProps {
  entries: Entry[];
  /** The ID of the line that Enter takes. */
  chosen: string | undefined;
  onFold(project: string, isOpen: boolean): void;
  /** For containers without a project. */
  unfolded: Unfolded;
  /** Nobody types into the field, so a question can have the keyboard. */
  isCalm: boolean;
  around: Around;
  onSort(by: SortBy): void;
  picks: Picks;
}

/** One line for each project, with its containers below it, and one for each container without a project. */
export function List({ entries, chosen, onFold, unfolded, isCalm, around, onSort, picks }: ListProps) {
  const { details } = around;
  const projects = useProjects()?.projects ?? [];
  const now = useNow();
  if (entries.length === 0) return null;
  const isPicking = entries.some((entry) => isPickable(entry) && picks.has(entry.id));
  return (
    <div ref={attachList} role="treegrid" aria-label="Environments and containers" className={classes(styles.rows, styles.list, isPicking && styles.picking)}>
      {isPicking ? <Picked entries={entries} picks={picks} /> : <Heads onSort={onSort} />}
      {entries.map((entry) =>
        entry.project ? (
          <ProjectRow key={entry.id} project={entry.project} details={details} now={now} isOpen={entry.isOpen} isChosen={rowId(entry.id) === chosen} onFold={(isOpen) => onFold(entry.id, isOpen)} picks={isPickable(entry) ? picks : undefined}>
            {entry.items.length > 0 && <Children project={entry.project} items={entry.items} details={details} now={now} chosen={chosen} />}
          </ProjectRow>
        ) : (
          <SingleRow
            key={entry.id}
            item={entry.item}
            details={details.get(entry.item.container?.Id ?? '')}
            now={now}
            isChosen={rowId(entry.id) === chosen}
            isOpen={unfolded.isOpen(entry.item)}
            onFold={() => unfolded.set(entry.item, !unfolded.isOpen(entry.item))}
            isAwaited={unfolded.isAwaited(entry.item)}
            onAwait={(isAwaited) => unfolded.await(entry.item, isAwaited)}
            isCalm={isCalm}
            around={around}
            projects={projects}
            picks={isPickable(entry) ? picks : undefined}
          />
        ),
      )}
    </div>
  );
}

interface ChildrenProps {
  project: Project;
  items: Item[];
  details: ReadonlyMap<string, ContainerDetails>;
  now: number;
  chosen: string | undefined;
}

function Children({ project, items, details, now, chosen }: ChildrenProps) {
  const help = useHelp(project);
  const asking = items.find(({ plan }) => plan?.problem?.missing);
  const { own, groups } = childrenOf(project, items);
  const row = (item: Item) => (
        <ContainerRow
          key={item.id}
          level={2}
          item={item}
          details={details.get(item.container?.Id ?? '')}
          now={now}
          began={isUnderWay(project) ? project.environment?.operation?.started : undefined}
          isChosen={rowId(item.id) === chosen}
          below={<Below item={item} project={project} help={help} asks={item === asking} />}
        />
  );
  return (
    <div className={styles.children}>
      {own.map(row)}
      {groups.map(({ group, items }) => (
        <GroupRow key={group.name} group={group} project={project} details={details} now={now} level={2}>
          {items.map(row)}
        </GroupRow>
      ))}
    </div>
  );
}

function Heads({ onSort }: { onSort(by: SortBy): void }) {
  const sort = (by: SortBy, title: string, tip: string) => (
    <button type="button" tabIndex={-1} className={styles.sort} data-tip={tip} onClick={() => onSort(by)}>
      {title}
    </button>
  );
  return (
    <div role="row" className={classes(styles.cells, styles.heads)}>
      <span role="columnheader" aria-label="State" />
      <span role="columnheader">{sort('name', 'Name', 'Sort by name')}</span>
      <span role="columnheader" aria-label="What it is" />
      <span role="columnheader">Ports</span>
      <span role="columnheader" aria-label="CPU time of the last seconds" />
      <span role="columnheader" className={styles.number}>
        {sort('cpu', 'CPU', 'Sort by current use')}
      </span>
      <span role="columnheader" className={styles.number}>
        {sort('memory', 'Memory', 'Sort by current use')}
      </span>
      <span role="columnheader" aria-label="What it does" />
    </div>
  );
}
