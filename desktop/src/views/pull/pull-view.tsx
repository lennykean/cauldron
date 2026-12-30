import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ImageSummary } from '@cauldron/api-client';
import { useHost } from '../../host/host.ts';
import { useLists } from '../../model/engine.ts';
import { bytes, duration, plural } from '../../model/format.ts';
import { withTag } from '../../model/pull.ts';
import { usePull, type PullState } from '../../model/use-pull.ts';
import { useSearch } from '../../model/use-search.ts';
import { Button } from '../../ui/button.tsx';
import { Field } from '../../ui/field.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { ImageName, Stars } from './image-name.tsx';
import { PullStrata } from './pull-strata.tsx';
import { DownloadActions } from '../download-actions.tsx';
import styles from './pull.module.css';

/** With `image`, it pulls at once, and with `search`, it only looks for something. */
export function PullView({ image, search }: { image?: string; search?: string }) {
  const host = useHost();
  const [text, setText] = useState(image ?? search ?? '');
  const { pull, start, cancel, forget } = usePull();
  useEffect(() => host.title(pull ? `Pull ${pull.image}` : 'Pull Image'), [host, pull?.image]);
  // Whoever opened this view with an image has already decided.
  useEffect(() => {
    if (image) start(image);
  }, [image, start]);

  const back = () => {
    forget();
    setText('');
  };
  if (pull) return <Pulling pull={pull} onCancel={cancel} onAgain={() => start(pull.image)} onBack={back} />;
  return <Search text={text} onText={setText} onPull={start} />;
}

function Search({ text, onText, onPull }: { text: string; onText(text: string): void; onPull(image: string): void }) {
  const { images } = useLists();
  const field = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const { found, searching, problem, isLocal } = useSearch(text);
  const here = useMemo(() => imagesHere(images), [images]);
  const wanted = text.trim();

  /** The name goes into the field, with the tag selected, so that the next key replaces it. */
  const choose = (name: string) => {
    const full = withTag(name);
    flushSync(() => onText(full));
    field.current!.focus();
    field.current!.setSelectionRange(name.length + 1, full.length);
  };
  const onKeyDown = (event: React.KeyboardEvent) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (!step) return;
    const rows = [...(list.current?.querySelectorAll<HTMLElement>('button[data-name]') ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement) + step;
    event.preventDefault();
    if (at < 0) field.current?.focus();
    else rows[at]?.focus();
  };

  return (
    <div className={styles.page} onKeyDown={onKeyDown}>
      <header>
        <h1>Pull image</h1>
      </header>
      <form
        className={styles.search}
        onSubmit={(event) => {
          event.preventDefault();
          if (wanted) onPull(wanted);
        }}
      >
        <Field ref={field} icon="search" aria-label="Image name" placeholder="Search or image name" value={text} onChange={onText} autoFocus />
        <Button look="solid" icon="pull" type="submit" disabled={!wanted}>
          Pull
        </Button>
        {searching && <Waiting label="Searching" />}
      </form>
      {problem && <p className={styles.problem}>{problem}</p>}
      <ul ref={list} className={styles.results} aria-label={wanted ? 'Results' : 'Popular images'}>
        {found.map(({ name, description, star_count, is_official }) => (
          <li key={name}>
            <button type="button" data-name={name} onClick={() => choose(name)} onDoubleClick={() => onPull(name)}>
              <ImageName name={name} isOfficial={is_official} />
              <span className={styles.description}>{description}</span>
              <span className={styles.here}>{here.has(name) && `${here.get(name)!.join(', ')} pulled`}</span>
              <Stars count={star_count} />
            </button>
          </li>
        ))}
        {wanted && !searching && !problem && found.length === 0 && <li className={styles.nothing}>No matches</li>}
      </ul>
      {wanted && isLocal && found.length > 0 && <p className={styles.note}>Only well-known images: this engine can’t search Docker Hub</p>}
    </div>
  );
}

function Pulling({ pull, onCancel, onAgain, onBack }: { pull: PullState; onCancel(): void; onAgain(): void; onBack(): void }) {
  const host = useHost();
  const { image, picture, status, error, speed, took } = pull;
  const { layers, received, total, progress } = picture;
  const fresh = layers.filter(({ state }) => state !== 'there').length;
  const left = speed > 0 ? ((total - received) / speed) * 1000 : 0;
  return (
    <div className={styles.page}>
      <header>
        <h1>{image}</h1>
        <div className={styles.actions}>
          {status === 'running' && (
            <Button look="outlined" icon="close" onClick={onCancel}>
              Cancel
            </Button>
          )}
          {status === 'done' && (
            <>
              <Button look="outlined" icon="image" onClick={() => host.do({ action: 'open', view: 'image', params: { image } })}>
                Show Image
              </Button>
              <Button look="solid" icon="start" onClick={() => host.do({ action: 'open', view: 'run', params: { image, start: true } })}>
                Run
              </Button>
            </>
          )}
          {(status === 'failed' || status === 'cancelled') && (
            <DownloadActions text={error}>
              <Button look="solid" icon="pull" onClick={onAgain}>
                Try Again
              </Button>
            </DownloadActions>
          )}
        </div>
      </header>
      <div className={styles.state} role="status">
        {status === 'running' &&
          (layers.length === 0 ? (
            <span>Asking the registry</span>
          ) : (
            <>
              <output className={styles.percent}>{Math.floor(progress * 100)}%</output>
              <span>
                {bytes(received)} of {bytes(total)}
              </span>
              {speed > 0 && received < total && (
                <span>
                  {bytes(speed)}/s, {duration(left + 999)} left
                </span>
              )}
            </>
          ))}
        {status === 'done' && <span>{fresh === 0 ? 'Up to date' : `${bytes(total)} in ${plural(fresh, 'new layer')}, in ${took < 1000 ? 'less than a second' : duration(took)}`}</span>}
        {status === 'cancelled' && <span>Cancelled</span>}
        {status === 'failed' && <span className={styles.failed}>{error}</span>}
        <button type="button" className={styles.back} onClick={onBack} hidden={status === 'running'}>
          Pull Another…
        </button>
      </div>
      <div className={styles.strata}>{status === 'running' && layers.length === 0 ? <Waiting /> : <PullStrata layers={layers} />}</div>
    </div>
  );
}

/** The tags that are here already, by the name of the image. */
export function imagesHere(images: ImageSummary[]): Map<string, string[]> {
  const here = new Map<string, string[]>();
  for (const name of images.flatMap(({ RepoTags }) => RepoTags ?? [])) {
    const colon = name.lastIndexOf(':');
    const image = name.slice(0, colon);
    here.set(image, [...(here.get(image) ?? []), name.slice(colon + 1)]);
  }
  return here;
}
