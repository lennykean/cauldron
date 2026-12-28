// A container that belongs to no project: its row, and below it what it asks for, why it has ended, or how to get to it.

import type { ContainerDetails } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useHost } from '../../host/host.ts';
import { wantsBack } from '../../model/changing.ts';
import { useEngine, useRuns } from '../../model/engine.ts';
import { statusOfItem, type Item, type Project } from '../../model/items.ts';
import { missingImage } from '../../model/making.ts';
import type { Around } from '../../model/run-plan.ts';
import { retryRun } from '../../model/runs.ts';
import { useStart } from '../../model/use-start.ts';
import { ContainerRow } from './container-row.tsx';
import { Instead } from './instead.tsx';
import { Reach } from './reach.tsx';
import { useRemoval } from './remove-question.tsx';
import { Failure } from './row-below.tsx';
import styles from './rows.module.css';
import type { Picks } from './use-picks.ts';
import { Wants } from './wants.tsx';
import { WayBack } from './way-back.tsx';

interface SingleRowProps {
  item: Item;
  details: ContainerDetails | undefined;
  now: number;
  isChosen: boolean;
  isOpen: boolean;
  onFold(): void;
  isAwaited: boolean;
  onAwait(isAwaited: boolean): void;
  isCalm: boolean;
  around: Around;
  projects: readonly Project[];
  picks: Picks | undefined;
}

export function SingleRow({ item, details, now, isChosen, isOpen, onFold, isAwaited, onAwait, isCalm, around, projects, picks }: SingleRowProps) {
  const host = useHost();
  const { cauldron, docker } = useEngine();
  const runs = useRuns()?.runs;
  const start = useStart();
  const { name, plan, container, ending } = item;
  const failed = (what: string) => (error: unknown) => host.do({ action: 'notify', kind: 'error', text: `Cannot ${what} ${name}: ${messageOf(error)}` });
  const status = statusOfItem(item);
  const wanted = plan ? (plan.lacks ?? []) : status === 'asks' ? ending!.names.slice(0, 1) : [];
  const removal = useRemoval(container && { name, container });
  // It has ended at once, but it can have the data of an earlier one.
  const cancel = () => (plan ? void cauldron.runs.cancel(name).catch(failed('remove')) : removal.ask());
  const again = async () => {
    const run = runs?.find(({ row }) => row.name === name);
    if (!run) return docker.containers.start(container!.Id);
    return retryRun(cauldron.runs, run);
  };
  const missing = plan?.state === 'failed' ? missingImage(plan.problem?.text ?? plan.text) : undefined;
  const instead = async (image: string) => {
    if ((await start(image)) !== undefined) await cauldron.runs.cancel(name);
  };
  const logs = container && (() => host.do({ action: 'open', view: 'container', params: { container: container.Id, tab: 'logs' } }));
  return (
    <ContainerRow
      item={item}
      details={details}
      now={now}
      isChosen={isChosen}
      alone={{ isOpen, onFold, picks, onRemove: removal.ask, onCancel: item.pulledBy === undefined && (plan || wanted.length > 0) ? cancel : undefined }}
      below={
        <>
          {removal.question}
          {wanted.length > 0 && (
            <Wants
              key={JSON.stringify([ending?.container, ending?.finishedAt, wanted])}
              name={name}
              wanted={wanted}
              others={ending?.names.slice(1) ?? []}
              lines={ending?.lines ?? []}
              isAwaited={isAwaited}
              onAsked={() => onAwait(false)}
              isCalm={isCalm}
              onAnswer={(variables, madeUp) => {
                onAwait(true);
                return cauldron.runs.answer(name, variables, { container: ending?.container, finishedAt: ending?.finishedAt, madeUp });
              }}
              onLogs={plan ? undefined : logs}
            />
          )}
          {container && !plan && wantsBack(container) && <WayBack container={container} />}
          {status === 'failed' && (isOpen || plan) && <Failure container={container} plan={plan} output={ending?.lines} isSecond={!!container && wantsBack(container)} onAgain={() => void again().catch(failed('start'))} onOutput={logs} />}
          {missing && <Instead className={styles.below} image={missing.image} onRun={(image) => void instead(image).catch(failed('replace'))} />}
          {isOpen && container && details && !plan && status !== 'failed' && wanted.length === 0 && <Reach container={container} details={details} around={around} projects={projects} />}
        </>
      }
    />
  );
}
