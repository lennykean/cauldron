import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DockerClient } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { LogBuffer, type Block } from '../log-buffer.ts';
import { IconButton } from './Icon.tsx';

/** How many lines to load from before the logs were opened. */
const TAIL = 1000;

interface Props {
  docker: DockerClient;
  id: string;
  name: string;
  state: string;
  /** Changes when the container starts again. Docker ends the logs when a container stops. */
  starts: number;
  onClose: () => void;
}

export function Logs({ docker, id, name, state, starts, onClose }: Props) {
  const [{ blocks, unfinished }, setText] = useState<{ blocks: { id: number; text: string }[]; unfinished: string[] }>({ blocks: [], unfinished: [] });
  const [error, setError] = useState<string>();
  const [isLoaded, setLoaded] = useState(false);
  const view = useRef<HTMLDivElement>(null);
  const isAtEnd = useRef(true);

  useEffect(() => view.current!.focus({ preventScroll: true }), [id]);

  // When the container disappears, the logs do too, and the focus should not get lost.
  useLayoutEffect(() => {
    const element = view.current!;
    return () => {
      if (element.contains(document.activeElement)) document.getElementById('containers')?.focus();
    };
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    const buffer = new LogBuffer();
    let frame = 0;
    // Draws at most once per frame, however fast the lines arrive.
    const draw = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        setText({ blocks: buffer.blocks.map(({ id, lines }: Block) => ({ id, text: lines.join('\n') })), unfinished: buffer.unfinished });
        setLoaded(true);
      });
    };
    (async () => {
      for await (const chunk of await docker.containers.logs(id, { follow: true, tail: TAIL, signal: abort.signal })) {
        buffer.add(chunk);
        draw();
      }
      draw();
    })().catch((error) => !abort.signal.aborted && setError(messageOf(error)));
    setError(undefined);
    return () => {
      abort.abort();
      cancelAnimationFrame(frame);
    };
  }, [docker, id, starts]);

  // Stays at the end while new lines arrive, unless the user has scrolled up.
  useLayoutEffect(() => {
    if (isAtEnd.current) view.current!.scrollTop = view.current!.scrollHeight;
  }, [blocks, unfinished]);

  const isEmpty = blocks.length === 0 && unfinished.length === 0;
  return (
    <section className="section logs" aria-labelledby="logs">
      <header>
        <h2 id="logs">
          Logs <span className="of">{name}</span> <span className="state">{state}</span>
        </h2>
        <IconButton icon="close" label="Close Logs" onClick={onClose} />
      </header>
      {error && (
        <p role="alert" className="message error">
          {error}
        </p>
      )}
      <div
        ref={view}
        className="lines"
        // A log for screen readers, but it does not read every new line aloud.
        role="log"
        aria-live="off"
        aria-label={`Logs of ${name}`}
        tabIndex={0}
        onKeyDown={(event) => event.key === 'Escape' && onClose()}
        onScroll={({ currentTarget: { scrollTop, scrollHeight, clientHeight } }) => (isAtEnd.current = scrollHeight - scrollTop - clientHeight < 8)}
      >
        {blocks.map(({ id, text }) => (
          <Lines key={id} text={text} />
        ))}
        {unfinished.map((line, index) => (
          <div key={index}>{line}</div>
        ))}
        {isEmpty && isLoaded && !error && <p className="empty">No output</p>}
      </div>
    </section>
  );
}

/** Only the last block changes, so the others do not have to be drawn again. */
const Lines = memo(({ text }: { text: string }) => <div>{text}</div>);
