// Asks before something ends that somebody has started by hand, or that is not saved: below the row of a container, and
// on the page of its project.

import type { ContainerSummary } from '@cauldron/api-client';
import { answersOf, aroundOf, linesOf, messageOf, titleOf, type EndingLine } from '@cauldron/shared';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useHost } from '../../host/host.ts';
import { beforeEnding, type EndingQuestion, type EndingWish } from '../../model/ending.ts';
import { useEngine, useLists } from '../../model/engine.ts';
import { useControl } from '../../model/use-container.ts';
import { Button } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { Icon } from '../../ui/icon.tsx';
import styles from './rows.module.css';

export interface EndingControl {
  /** Does it at once if nothing gets lost. */
  ask(wish: EndingWish, act: () => void): void;
  isBusy: boolean;
  question: ReactNode;
}

export function useEnding(): EndingControl {
  const host = useHost();
  const clients = useEngine();
  const [isBusy, setBusy] = useState(false);
  const [open, setOpen] = useState<EndingQuestion>();
  const pending = useRef<AbortController>(undefined);
  useLayoutEffect(() => () => pending.current?.abort(), []);

  const cancel = () => {
    pending.current?.abort();
    setOpen(undefined);
    setBusy(false);
  };
  const busy = async (work: Promise<EndingQuestion | undefined>) => {
    const { signal } = pending.current!;
    setBusy(true);
    try {
      const next = await work;
      if (!signal.aborted) setOpen(next);
    } catch (error) {
      if (!signal.aborted) host.do({ action: 'notify', kind: 'error', text: messageOf(error) });
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  };
  const ask = (wish: EndingWish, act: () => void) => {
    cancel();
    const controller = new AbortController();
    pending.current = controller;
    void busy(beforeEnding(clients, wish, (place, save) => host.ask('unsaved', { place, save }), act, controller.signal));
  };
  return {
    ask,
    isBusy,
    question: open && <Question {...open} isBusy={isBusy} onAnswer={(saves) => void busy(open.answer(saves))} onCancel={cancel} />,
  };
}

/** The controls of one container, which ask before a stop or a restart. */
export function useCarefulControl(container: Pick<ContainerSummary, 'Id' | 'Names' | 'Labels'>) {
  const control = useControl(container);
  const { containers } = useLists();
  const { ask, isBusy, question } = useEnding();
  const run = (what: Parameters<typeof control.run>[0]) => {
    const now = containers.find(({ Id }) => Id === container.Id);
    // Whoever kills it because it takes so long to stop has had the question.
    if (!now || what === 'start' || control.doing) return void control.run(what);
    ask({ act: what === 'kill' ? 'stop' : what, ...aroundOf(now), containers: [now] }, () => void control.run(what));
  };
  /** Whoever has just pressed Stop does not press Start with the next key, when the button has changed. */
  const isBlocked = isBusy || !!control.doing;
  return { ...control, run, isBlocked, question };
}

const ICONS = { agent: 'agent', terminal: 'terminal', file: 'file' } as const;

function Lines({ lines }: { lines: readonly EndingLine[] }) {
  return (
    <dl className={styles.lines}>
      {lines.map(({ title, parts }) => (
        <div key={title}>
          <dt>{title}</dt>
          <dd>
            {parts.map(({ icon, strong, text }, index) => (
              <span key={index} className={styles.part}>
                {icon && <Icon name={ICONS[icon]} />}
                {strong && <b data-mono={icon === 'terminal' || undefined}>{strong}</b>}
                {text && <span data-cut={icon && ''}>{text}</span>}
              </span>
            ))}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Question({ ending, problem, isBusy, onAnswer, onCancel }: EndingQuestion & { isBusy: boolean; onAnswer(saves: boolean): void; onCancel(): void }) {
  const title = titleOf(ending);
  return (
    <div className={classes(styles.below, styles.ending)} role="alertdialog" aria-label={title} onKeyDown={({ key }) => key === 'Escape' && onCancel()}>
      <strong>{title}</strong>
      <Lines lines={linesOf(ending)} />
      {problem && (
        <p className={styles.problem} role="alert">
          {problem}
        </p>
      )}
      <span className={styles.buttons}>
        {answersOf(ending).map(({ text, saves }, index) => (
          <Button key={text} small look={index === 0 ? 'solid' : undefined} disabled={isBusy} onClick={() => onAnswer(saves)}>
            {text}
          </Button>
        ))}
        {/* Whoever only presses Enter or Escape loses nothing. */}
        <Button small onClick={onCancel} autoFocus>
          Cancel
        </Button>
      </span>
    </div>
  );
}
