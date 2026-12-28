// The only questions of this page. They name what is gone for ever, and what comes back only as a number.

import type { Environment, Kept, KeptThing } from '@cauldron/api-client';
import { insideOf, messageOf, nameOf, wordsForInside } from '@cauldron/shared';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useHost } from '../../host/host.ts';
import { useEngine } from '../../model/engine.ts';
import { bytes } from '../../model/format.ts';
import { listed } from '../../model/items.ts';
import { ENDS, lookInto, LOST, resolveRemoved, wordsForRemoval, type Found, type Removed } from '../../model/removal.ts';
import { freedBy, PROJECT_FILES, type Row, type UsedRow } from '../../model/space.ts';
import { Button } from '../../ui/button.tsx';
import { Check } from '../../ui/field.tsx';
import { SaveCopy } from './save-copy.tsx';
import styles from './space.module.css';
import type { Inside } from './use-kept.ts';
import { useUnsaved } from './use-unsaved.ts';

interface AskForGoodProps {
  /** Nothing can make these again. */
  rows: readonly Row[];
  insides: ReadonlyMap<string, Inside>;
  onAnswer(yes: boolean): void;
}

export function AskForGood({ rows, insides, onAnswer }: AskForGoodProps) {
  const things = rows.flatMap(({ things }) => things);
  return (
    <Question
      title={rows.length === 1 ? `Remove “${rows[0]!.name}”?` : `Remove ${rows.length} items?`}
      lost={rows.map((row) => (
        <li key={row.id}>
          <strong>{row.name}</strong> {[bytes(row.size), row.about, insides.get(row.things[0]!.id)?.text].filter(Boolean).join(' · ')}
        </li>
      ))}
      copied={things}
      onCancel={() => onAnswer(false)}
      yes={
        <Button look="solid" onClick={() => onAnswer(true)}>
          Remove
        </Button>
      }
    />
  );
}

export interface UsedAnswer {
  withData: boolean;
  /** These go too. */
  images: KeptThing[];
}

const isContainer = ({ kind }: KeptThing) => kind === 'container';

/** Volumes and images that nothing else needs. */
function onlyIn({ things }: UsedRow): (thing: KeptThing) => boolean {
  const own = new Set(things.filter(isContainer).map(({ id }) => id));
  return ({ neededBy }) => neededBy.every((id) => own.has(id));
}

const imagesOnlyIn = (row: UsedRow): KeptThing[] => row.things.filter((thing) => thing.kind === 'image' && thing.returns !== 'never' && onlyIn(row)(thing));

interface ImagesTickProps {
  images: KeptThing[];
  kept: Kept;
  isOn: boolean;
  onChange(isOn: boolean): void;
}

function ImagesTick({ images, kept, isOn, onChange }: ImagesTickProps) {
  const size = freedBy(kept, [{ things: images }]);
  if (images.length === 0 || size === 0) return null;
  return (
    <Check checked={isOn} onChange={onChange}>
      Also remove {images.length === 1 ? 'its image' : `${images.length} images`}, {bytes(size)}
    </Check>
  );
}

interface AskForRemovedProps {
  removed: Removed;
  row: UsedRow;
  kept: Kept;
  initial?: Found;
  onWorkedIn?(environment: Environment): void;
  onAnswer(answer: (UsedAnswer & { found: Found; removed: Removed }) | undefined): void;
}

/** The same question as below the row of a container, or of a project that nobody works in. */
export function AskForRemoved({ removed, row, kept, initial, onWorkedIn, onAnswer }: AskForRemovedProps) {
  const engine = useEngine();
  const host = useHost();
  const [state, setState] = useState<{ removed: Removed; found: Found } | undefined>(initial ? { removed, found: initial } : undefined);
  const [withData, setWithData] = useState(false);
  const [frees, setFrees] = useState(true);
  useEffect(() => {
    if (initial) {
      setState({ removed, found: initial });
      return;
    }
    let isOpen = true;
    resolveRemoved(engine, removed)
      .then(async (resolved) => {
        if (!isOpen) return;
        if (resolved.environment && !resolved.environment.runsOnly && onWorkedIn) {
          onWorkedIn(resolved.environment);
          return;
        }
        const found = await lookInto(engine, resolved);
        if (isOpen) setState({ removed: resolved, found });
      })
      .catch((error) => {
        if (!isOpen) return;
        host.do({ action: 'notify', kind: 'error', text: `Cannot remove ${removed.name}: ${messageOf(error)}` });
        onAnswer(undefined);
      });
    return () => void (isOpen = false);
    // The question is about what was there when somebody has asked for it.
  }, [initial]);
  if (!state) return null;
  const { title, about, lost, ends, data, note } = wordsForRemoval(state.removed, state.found);
  const images = imagesOnlyIn(row);
  const files = state.removed.environment?.volume;
  return (
    <Question
      title={title}
      lost={lost && <li>{lost}</li>}
      copied={lost && files ? [{ kind: 'volume', id: files, names: [state.removed.name] }] : []}
      onCancel={() => onAnswer(undefined)}
      yes={
        <Button look="solid" onClick={() => onAnswer({ removed: state.removed, found: state.found, withData, images: frees ? images : [] })}>
          Remove
        </Button>
      }
    >
      {note && <p>{note}</p>}
      {about && <p>{about}</p>}
      {ends && <p>{ENDS} {ends}</p>}
      {data && (
        <Check checked={withData} onChange={setWithData}>
          {data}
        </Check>
      )}
      <ImagesTick images={images} kept={kept} isOn={frees} onChange={setFrees} />
    </Question>
  );
}

interface AskForUsedProps {
  row: UsedRow;
  /** Other Compose projects that somebody has started in a terminal of this one, perhaps days ago. */
  groups: readonly string[];
  kept: Kept;
  onAnswer(answer: UsedAnswer | undefined): void;
}

/** About a project that somebody works in. Its files are not a copy, so they are data as well. */
export function AskForUsed({ row, groups, kept, onAnswer }: AskForUsedProps) {
  const [frees, setFrees] = useState(true);
  const { name, things } = row;
  const count = things.filter(isContainer).length;
  // A cache comes back by itself, so nobody loses it.
  const volumes = things.filter((thing) => thing.kind === 'volume' && !thing.isCache && onlyIn(row)(thing));
  const images = imagesOnlyIn(row);
  const unsaved = useUnsaved(name);
  const { check, retry } = useEnds(things);
  const blocked = !check || !!check.problem;
  const partOf = (thing: KeptThing) => row.parts.find(({ icon, name }) => icon === 'volume' && (thing.names.includes(name) || (name === PROJECT_FILES && thing.id === unsaved?.volume)));
  return (
    <Question
      title={`Remove “${name}”`}
      lost={
        volumes.length > 0
          ? volumes.map((thing) => {
              const isFiles = thing.id === unsaved?.volume;
              return (
                <li key={thing.id}>
                  <strong>{isFiles ? PROJECT_FILES : (thing.names[0] ?? thing.id)}</strong> {[bytes(thing.size ?? 0), isFiles ? unsaved.text : partOf(thing)?.about].filter(Boolean).join(' · ')}
                </li>
              );
            })
          : [<li key="itself">Files changed in the {count === 1 ? 'container' : 'containers'}, {bytes(row.parts.find(({ icon }) => icon === 'container')?.size ?? 0)}.</li>]
      }
      copied={volumes}
      onCancel={() => onAnswer(undefined)}
      yes={
        <>
          <Button look="solid" disabled={blocked} onClick={() => onAnswer({ withData: true, images: frees ? images : [] })}>
            Remove
          </Button>
          <Button look="outlined" disabled={blocked} onClick={() => onAnswer({ withData: false, images: [] })}>
            Remove Containers Only
          </Button>
        </>
      }
    >
      {groups.length > 0 && <p>Also removes the containers of {listed(groups)}.</p>}
      {!check && <p role="status">Checking…</p>}
      {check?.ends && <p>{ENDS} {check.ends}</p>}
      {check?.problem && <p role="alert">{check.problem} <Button link onClick={retry}>Retry</Button></p>}
      <ImagesTick images={images} kept={kept} isOn={frees} onChange={setFrees} />
    </Question>
  );
}

/** What somebody has started by hand in its containers. */
function useEnds(things: readonly KeptThing[]) {
  const engine = useEngine();
  const [result, setResult] = useState<{ things: readonly KeptThing[]; ends?: string; problem?: string }>();
  const check = result?.things === things ? result : undefined;
  useEffect(() => {
    if (check) return;
    let isOpen = true;
    const look = async () => {
      const running = new Map((await engine.docker.containers.list()).map((container) => [container.Id, nameOf(container)]));
      const ids = things.filter((thing) => isContainer(thing) && running.has(thing.id)).map(({ id }) => id);
      const errors: string[] = [];
      const inside = await insideOf(engine, ids, (id, error) => errors.push(`Cannot check ${running.get(id)}: ${messageOf(error)}`));
      if (isOpen) setResult({ things, ends: wordsForInside(inside), problem: errors.join(' · ') });
    };
    look().catch((error) => {
      if (isOpen) setResult({ things, problem: `Cannot check running programs: ${messageOf(error)}` });
    });
    return () => void (isOpen = false);
  }, [engine, things, check]);
  return { check, retry: () => setResult(undefined) };
}

interface QuestionProps {
  title: string;
  lost: ReactNode;
  /** What *Save a Copy First* saves. */
  copied: readonly Pick<KeptThing, 'kind' | 'id' | 'names'>[];
  yes: ReactNode;
  onCancel(): void;
  children?: ReactNode;
}

function Question({ title, lost, copied, yes, onCancel, children }: QuestionProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    // Whoever only presses Enter loses nothing.
    cancel.current?.focus();
    return () => element.close();
  }, []);
  return (
    <dialog ref={dialog} role="alertdialog" aria-label={title} className={styles.question} onCancel={(event) => (event.preventDefault(), onCancel())} onKeyDown={(event) => event.stopPropagation()}>
      <h3>{title}</h3>
      {lost && (
        <>
          <p>{LOST}</p>
          <ul>{lost}</ul>
        </>
      )}
      {children}
      <div className={styles.answers}>
        {yes}
        {copied.length > 0 && <SaveCopy things={copied} />}
        <Button look="outlined" ref={cancel} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </dialog>
  );
}
