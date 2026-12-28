// Without an image, the page for running helps to find one.

import type { FoundImage } from '@cauldron/api-client';
import { useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useHost } from '../../host/host.ts';
import { useLists } from '../../model/engine.ts';
import { isCommand } from '../../model/run-options.ts';
import { useSearch } from '../../model/use-search.ts';
import { Button } from '../../ui/button.tsx';
import { Field } from '../../ui/field.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { NotStarted } from '../containers/instead.tsx';
import { ImageName, Stars } from '../pull/image-name.tsx';
import { imagesHere } from '../pull/pull-view.tsx';
import styles from './run.module.css';

interface RunSearchProps {
  /** What somebody has already looked for elsewhere. */
  search: string | undefined;
  /** Runs an image or a whole command at once. */
  onRun(image: string): void;
  isStarting: boolean;
  problem: string | undefined;
}

export function RunSearch({ search, onRun, isStarting, problem }: RunSearchProps) {
  const host = useHost();
  const { images } = useLists();
  const [text, setText] = useState(search ?? '');
  const form = useRef<HTMLFormElement>(null);
  const wanted = text.trim();
  const isWhole = isCommand(wanted);
  const { found, searching, problem: searchProblem, isLocal } = useSearch(isWhole ? '' : text);
  const here = useMemo(() => imagesHere(images), [images]);
  // Those that are here can come from a registry that nobody can search.
  const own = [...here.keys()].filter((name) => name !== '<none>' && !name.startsWith('cauldron/') && name.includes(wanted) && !found.some((image) => image.name === name));
  const all = isWhole ? [] : [...own.map((name): FoundImage => ({ name, description: '', star_count: 0, is_official: false })), ...found];
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (wanted && !isStarting) onRun(wanted);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    const stops = [...form.current!.querySelectorAll<HTMLElement>('input, button[data-name]')];
    stops[stops.indexOf(document.activeElement as HTMLElement) + step]?.focus();
    event.preventDefault();
  };
  return (
    <form ref={form} className={styles.page} onSubmit={submit} onKeyDown={onKeyDown}>
      <header>
        <h1>Run container</h1>
        {searching && <Waiting label="Searching" />}
        <Button look="solid" icon="start" type="submit" disabled={!wanted || isStarting}>
          {isStarting ? 'Starting…' : 'Run'}
        </Button>
      </header>
      <Field icon="search" aria-label="Image or docker run command" placeholder="Image or docker run command" value={text} onChange={setText} autoFocus />
      {problem ? (
        <NotStarted className={styles.failed} text={problem} onRun={onRun} />
      ) : (
        searchProblem && (
          <p className={styles.failed} role="alert">
            {searchProblem}
          </p>
        )
      )}
      <ul className={styles.images} aria-label={wanted ? 'Results' : 'Popular images'}>
        {all.map(({ name, description, star_count, is_official }) => (
          <li key={name}>
            <button type="button" data-name={name} data-tip="Options…" onClick={() => host.do({ action: 'open', view: 'run', params: { image: name } })}>
              <ImageName name={name} isOfficial={is_official} />
              <span data-cut>{description}</span>
              <span>{here.has(name) && 'pulled'}</span>
              <Stars count={star_count} />
            </button>
            <Button look="outlined" small aria-label={`Run ${name}`} disabled={isStarting} onClick={() => onRun(here.get(name)?.includes('latest') === false ? `${name}:${here.get(name)![0]}` : name)}>
              Run
            </Button>
          </li>
        ))}
      </ul>
      {wanted && !isWhole && !searching && !searchProblem && all.length === 0 && <p className={styles.note}>No matches</p>}
      {wanted && !isWhole && !searching && isLocal && <p className={styles.note}>Only well-known images: this engine can’t search Docker Hub</p>}
    </form>
  );
}
