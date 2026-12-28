// Bulk removal requires confirmation if any selected item cannot be recreated.

import type { Environment } from '@cauldron/api-client';
import { keepStill, messageOf } from '@cauldron/shared';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useHost } from '../../host/host.ts';
import { diskLimit } from '../../../../extension/container-tools/src/room-words.ts';
import { useEngine, useProjects } from '../../model/engine.ts';
import { bytes, plural, time } from '../../model/format.ts';
import { groupsOf } from '../../model/items.ts';
import { afterRefusal, RemovalRefusedError, removeRows, removeWhole, removeWorkedIn, type Found, type Removed } from '../../model/removal.ts';
import { freedBy, hasText, isTickedAtFirst, keyOf, sortKept, spaceWarning, type Row, type Space, type UsedRow } from '../../model/space.ts';
import type { ViewParams } from '../../protocol.ts';
import { Button } from '../../ui/button.tsx';
import { Field } from '../../ui/field.tsx';
import { Icon } from '../../ui/icon.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { NoEngine } from '../no-engine.tsx';
import { BelowRow, Group, LooseRow, UsedRowLines } from './rows.tsx';
import { Disk } from './disk.tsx';
import { AskForGood, AskForRemoved, AskForUsed, type UsedAnswer } from './question.tsx';
import styles from './space.module.css';
import { insideOf, useInsides, useKept } from './use-kept.ts';

const NOTHING: readonly never[] = [];

export function SpaceView({ find = '', ask, all = false }: ViewParams['space']) {
  const host = useHost();
  const { counted, hasFailed, look } = useKept();
  const projects = useProjects();
  const insides = useInsides(counted?.kept.things.filter(({ neededBy, isOurs }) => neededBy.length === 0 && !isOurs) ?? NOTHING);
  useEffect(() => host.title('Space'), [host]);

  const kept = useMemo(() => {
    if (!counted) return undefined;
    // Nothing is lost with a volume that has no files.
    const things = counted.kept.things.map((thing) => (thing.kind === 'volume' && insides.get(thing.id)?.isEmpty ? { ...thing, returns: 'byItself' as const } : thing));
    return { ...counted.kept, things };
  }, [counted, insides]);
  const space = useMemo(() => kept && projects && sortKept({ kept, ...projects }), [kept, projects]);

  if (!kept || !space || !counted) return hasFailed ? <NoEngine /> : <Waiting label="Counting" />;
  return <Everything {...{ space, kept, counted, hasFailed, look, insides, find, ask, all }} />;
}

interface EverythingProps {
  space: Space;
  kept: NonNullable<ReturnType<typeof useKept>['counted']>['kept'];
  counted: NonNullable<ReturnType<typeof useKept>['counted']>;
  hasFailed: boolean;
  look: ReturnType<typeof useKept>['look'];
  insides: ReturnType<typeof useInsides>;
  find: string;
  ask: string | undefined;
  all: boolean;
}

/** What has happened to the rows that were chosen. */
type Outcome = { result?: string; stays: string[]; problem?: string };

function Everything({ space, kept, counted, hasFailed, look, insides, find, ask, all }: EverythingProps) {
  const host = useHost();
  const clients = useEngine();
  const projects = useProjects();
  const [text, setText] = useState(find);
  /** What somebody has ticked or not, where that is not what was ticked before. */
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>(() => new Map(all ? space.back.filter(({ lastUsed }) => lastUsed !== 'now').map(({ id }) => [id, true]) : []));
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(find ? space.used.map(({ id }) => id) : []));
  const [at, setAt] = useState<string>();
  const [going, setGoing] = useState<{ ids: ReadonlySet<string>; stop: AbortController }>();
  /** About one that is in use, or about everything that is ticked. */
  const [asks, setAsks] = useState<{ used?: string; found?: Found; removed?: Removed; environment?: Environment } | undefined>(ask ? { used: `project:${ask}` } : undefined);
  const [outcome, setOutcome] = useState<Outcome>();
  const filter = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);

  const fits = useCallback((row: Row) => !text.trim() || hasText(row, text), [text]);
  const [back, only, used] = [space.back.filter(fits), space.only.filter(fits), space.used.filter(fits)];
  const loose = [...back, ...only];
  const isTicked = (row: Row) => choices.get(row.id) ?? isTickedAtFirst(row);
  const isGoing = ({ id }: Row) => going?.ids.has(id) ?? false;
  // Only what somebody can see: a filter hides nothing that goes.
  const ticked = loose.filter((row) => isTicked(row) && !isGoing(row));
  const forGood = ticked.filter(({ returns }) => returns === 'never');
  const amount = freedBy(kept, ticked);
  const selection = amount > space.size ? plural(ticked.length, 'item') : bytes(amount);

  const tick = (rows: readonly Row[], on: boolean) => setChoices((known) => new Map([...known, ...rows.map(({ id }) => [id, on] as const)]));
  const fold = (id: string) => setOpen((known) => (known.has(id) ? new Set([...known].filter((one) => one !== id)) : new Set(known).add(id)));

  /** Does something with these rows, and says then what the browser has given back. */
  const remove = async (rows: readonly Row[], work: (stop: AbortSignal) => Promise<string[]>) => {
    const stop = new AbortController();
    setAsks(undefined);
    setOutcome(undefined);
    setGoing({ ids: new Set(rows.map(({ id }) => id)), stop });
    let [stays, problem]: [string[], string | undefined] = [[], undefined];
    try {
      stays = await work(stop.signal);
    } catch (error) {
      problem = messageOf(error);
    }
    const after = await look();
    const left = new Set(after?.kept.things.map(keyOf));
    const things = after ? kept.things.filter((thing) => !left.has(keyOf(thing))) : [];
    // A cache is emptied, and stays.
    const smaller = after ? kept.things.map((thing) => (thing.isCache && left.has(keyOf(thing)) ? Math.max(0, (thing.size ?? 0) - (after.kept.things.find((one) => keyOf(one) === keyOf(thing))?.size ?? 0)) : 0)) : [];
    const freed = freedBy(kept, [{ things }]) + smaller.reduce((sum, size) => sum + size, 0);
    let result = freed > 0 ? `${bytes(freed)} freed` : undefined;
    if (freed > space.size) result = stays.length || problem ? undefined : 'Removed';
    setOutcome({ result, stays, problem });
    setGoing(undefined);
    grid.current?.focus({ preventScroll: true });
  };
  const removeTicked = () =>
    remove(ticked, async (signal) => {
      const left = await removeRows(clients, ticked, signal);
      // It is in use now, so it is not ticked any more when it is back.
      tick(left.map(({ row }) => row), false);
      return left.map(({ row, text }) => `${row.name} is still there${text ? `: ${text}` : ', it is in use now'}.`);
    });
  const environmentOf = (row: UsedRow) =>
    (asks?.used === row.id ? asks.environment : undefined) ?? projects?.projects.find(({ name }) => row.kind === 'project' && name === row.name)?.environment;
  /** A project that somebody works in has a question of its own. */
  const isWorkedIn = (row: UsedRow) => !!environmentOf(row) && !environmentOf(row)!.runsOnly;
  const removedOf = (row: UsedRow): Removed | undefined => {
    if (asks?.used === row.id && asks.removed) return asks.removed;
    if (row.kind === 'project') return { name: row.name, environment: environmentOf(row) };
    const container = projects?.others.find(({ container }) => row.id === `container:${container?.Id}`)?.container;
    return container && { name: row.name, container };
  };
  const removeOne = async (row: UsedRow, { withData, images }: UsedAnswer, found?: Found, resolved?: Removed) => {
    const removed = resolved ?? removedOf(row);
    let refused: Found | undefined;
    await remove([row], async (signal) => {
      if (found) {
        try {
          await removeWhole(clients, removed!, found, withData);
        } catch (error) {
          if (error instanceof RemovalRefusedError) {
            refused = afterRefusal(found, error, true);
            return [];
          }
          throw error;
        }
      } else {
        await removeWorkedIn(clients, environmentOf(row)!, withData);
      }
      const left = await removeRows(clients, images.map((thing) => ({ ...row, name: thing.names[0] ?? row.name, things: [thing] })), signal);
      return left.map(({ row, text }) => `${row.name} is still there${text ? `: ${text}` : ', it is in use now'}.`);
    });
    if (refused) setAsks({ used: row.id, found: refused, removed });
  };
  const press = () => (forGood.length > 0 ? setAsks({}) : void removeTicked());

  const lines = [...loose, ...used].map(({ id }) => id);
  const move = (by: number) => {
    const next = lines[Math.max(0, Math.min(lines.length - 1, lines.indexOf(at ?? '') + by))];
    setAt(next);
    grid.current?.focus({ preventScroll: true });
    if (next) document.getElementById(rowId(next))?.scrollIntoView({ block: 'nearest' });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const { key, metaKey, ctrlKey, altKey, target } = event;
    const isTyping = target === filter.current;
    const row = loose.find(({ id }) => id === at);
    const usedRow = used.find(({ id }) => id === at);
    if (asks || (!isTyping && target !== grid.current && (key === ' ' || key === 'Enter') && !metaKey && !ctrlKey)) return;
    if (key === 'ArrowDown') move(1);
    else if (key === 'ArrowUp') move(-1);
    else if (key === 'Enter' && (metaKey || ctrlKey)) ticked.length > 0 && !going && press();
    else if (key === 'Escape' && text) setText('');
    else if (isTyping) return;
    else if (key === ' ' && row) tick([row], !isTicked(row));
    else if (key === 'ArrowRight' && usedRow && !open.has(usedRow.id)) fold(usedRow.id);
    else if (key === 'ArrowLeft' && usedRow && open.has(usedRow.id)) fold(usedRow.id);
    else if (key === 'Backspace' && metaKey && usedRow && usedRow.kind !== 'own') setAsks({ used: usedRow.id });
    else if (key.length === 1 && key !== ' ' && !metaKey && !ctrlKey && !altKey) {
      // The letter itself comes into the field after this.
      filter.current?.focus();
      return;
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const looseRow = (row: Row) => (
    <LooseRow
      key={row.id}
      id={rowId(row.id)}
      row={row}
      isAt={at === row.id}
      isGoing={isGoing(row)}
      isTicked={isTicked(row)}
      onTick={(on) => tick([row], on)}
      onChoose={() => setAt(row.id)}
      inside={insideOf(insides, row)}
      onLook={row.things[0]?.kind === 'volume' ? () => host.do({ action: 'files', volume: row.things[0]!.id }) : undefined}
    />
  );
  const attachGrid = useCallback((el: HTMLDivElement | null) => {
    grid.current = el;
    return keepStill(el);
  }, []);
  const asked = space.used.find(({ id }) => id === asks?.used);
  const groups = groupsOf(projects?.projects.find(({ name }) => asked?.kind === 'project' && name === asked.name)?.items ?? []).groups.map(({ name }) => name);
  const isFirst = space.back.length + space.only.length === 0 && space.used.every(({ kind }) => kind === 'own');
  const isFound = loose.length + used.length > 0;
  const limit = diskLimit(counted.disk);
  return (
    <div className={styles.page} onKeyDown={onKeyDown}>
      <header className={styles.top}>
        <h1>Space</h1>
        <p>
          {space.isCounting && 'at least '}
          <strong>{bytes(space.size)}</strong>
          {limit !== undefined && ` of ${bytes(limit)}`} <Status {...{ going, outcome, counted, hasFailed }} />
        </p>
        <span className={styles.go}>
          <Button onClick={() => host.do({ action: 'save-everything' })}>
            Backup and restore…
          </Button>
          {going ? (
            <Button look="outlined" onClick={() => going.stop.abort()}>
              Cancel
            </Button>
          ) : hasFailed ? (
            <Button look="outlined" onClick={() => void look()}>
              Try Again
            </Button>
          ) : (
            !isFirst && (
              <Button look={ticked.length > 0 ? 'solid' : 'outlined'} disabled={ticked.length === 0} onClick={press}>
                {ticked.length === 0 ? 'Remove' : `Remove ${selection}${forGood.length > 0 ? '…' : ''}`}
              </Button>
            )
          )}
        </span>
      </header>
      <Disk space={space} disk={counted.disk} kept={kept} onFind={(text) => (setText(text), setOpen(new Set(space.used.map(({ id }) => id))))} onResized={() => void look()} />
      <Field
        ref={filter}
        type="search"
        icon="filter"
        className={styles.filter}
        value={text}
        onChange={setText}
        placeholder="Filter"
        aria-label="Filter"
      />
      <div
        ref={attachGrid}
        role="grid"
        aria-label="What Cauldron keeps"
        tabIndex={0}
        className={styles.kept}
        data-old={hasFailed ? '' : undefined}
      >
        <div className={styles.names} role="row">
          <span />
          <span />
          <span role="columnheader">Name</span>
          <span />
          <span role="columnheader">Last used</span>
          <span />
          <span role="columnheader">Size</span>
        </div>
        {!isFound && <BelowRow isAlone>No matches</BelowRow>}
        <Group title="Reclaimable" rows={back} isTicked={isTicked} onTick={(on) => tick(back, on)}>
          {looseRow}
        </Group>
        <Group title="Unused, can’t be restored" rows={only} isTicked={isTicked} onTick={(on) => tick(only, on)}>
          {looseRow}
        </Group>
        <Group title="In use" rows={used}>
          {(row) => (
            <UsedRowLines
              key={row.id}
              id={rowId(row.id)}
              row={row}
              isAt={at === row.id}
              isOpen={open.has(row.id)}
              isGoing={isGoing(row)}
              onFold={() => (setAt(row.id), fold(row.id))}
              onRemove={going ? undefined : () => setAsks({ used: row.id })}
            />
          )}
        </Group>
      </div>
      {asked && !isWorkedIn(asked) && removedOf(asked) && (
        <AskForRemoved
          key={asked.id}
          removed={removedOf(asked)!}
          row={asked}
          kept={kept}
          initial={asks?.found}
          onWorkedIn={(environment) => setAsks({ used: asked.id, environment })}
          onAnswer={(answer) => (answer ? void removeOne(asked, answer, answer.found, answer.removed) : setAsks(undefined))}
        />
      )}
      {asked && isWorkedIn(asked) && <AskForUsed row={asked} groups={groups} kept={kept} onAnswer={(answer) => (answer ? void removeOne(asked, answer) : setAsks(undefined))} />}
      {asks && !asks.used && <AskForGood rows={forGood} insides={insides} onAnswer={(yes) => (yes ? void removeTicked() : setAsks(undefined))} />}
    </div>
  );
}

const rowId = (id: string): string => `kept ${id}`;

type StatusProps = Pick<EverythingProps, 'counted' | 'hasFailed'> & { going: { ids: ReadonlySet<string> } | undefined; outcome: Outcome | undefined };

/** At the end of the first line, if there is something to say. */
function Status({ going, outcome, counted: { disk, at }, hasFailed }: StatusProps): ReactNode {
  if (going) return <span role="status">Removing {plural(going.ids.size, 'item')}</span>;
  if (hasFailed) return <span role="status">Engine not responding, numbers from {time(at)}</span>;
  if (outcome) {
    const { result, stays, problem } = outcome;
    return (
      <span role="status">
        {result && (
          <>
            <span className={styles.good}>
              <Icon name="check" />
            </span>{' '}
            {result}{stays.length > 0 || problem ? '. ' : ''}
          </>
        )}
        {stays.length > 0 && listedSentences(stays)}
        {problem && <span className={styles.bad}>{problem}</span>}
      </span>
    );
  }
  const warning = disk && spaceWarning(disk);
  return warning ? <span className={styles.tight}>{warning}</span> : null;
}

const MOST_SENTENCES = 3;
const listedSentences = (all: readonly string[]): string => (all.length <= MOST_SENTENCES ? all.join(' ') : `${all.slice(0, MOST_SENTENCES).join(' ')} And ${all.length - MOST_SENTENCES} more.`);
