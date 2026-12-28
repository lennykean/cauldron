import { useId, useRef, useState } from 'react';
import type { DockerClient, PullProgress } from '@cauldron/api-client';
import { messageOf, runImage, type RunInput } from '@cauldron/shared';
import { useAnnounce } from './Announcer.tsx';
import { Icon } from './Icon.tsx';

const EMPTY: RunInput = { image: '', name: '', ports: '', env: '', command: '' };

type State = { step: 'idle' } | { step: 'starting' } | { step: 'pulling'; progress: PullProgress } | { step: 'failed'; message: string } | { step: 'warned'; message: string };

export function RunForm({ docker }: { docker: DockerClient }) {
  const [input, setInput] = useState(EMPTY);
  const [state, setState] = useState<State>({ step: 'idle' });
  const imageRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const abort = useRef<AbortController>(undefined);
  const announce = useAnnounce();
  const id = useId();
  const isBusy = state.step === 'starting' || state.step === 'pulling';
  const image = input.image.trim();

  const run = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isBusy) return;
    imageRef.current!.focus();
    if (!image) return setState({ step: 'failed', message: 'Enter an image, for example nginx:alpine' });
    abort.current = new AbortController();
    setState({ step: 'starting' });
    let isPulling = false;
    const showProgress = (progress: PullProgress) => {
      if (!isPulling) announce(`Pulling ${image}`);
      isPulling = true;
      setState({ step: 'pulling', progress });
    };
    try {
      const { name, warnings } = await runImage(docker, input, showProgress, abort.current.signal);
      announce(`${name} has started`);
      setInput(EMPTY);
      setState(warnings.length > 0 ? { step: 'warned', message: `${name}: ${warnings.join(' ')}` } : { step: 'idle' });
    } catch (error) {
      if (abort.current.signal.aborted) setState({ step: 'idle' });
      else setState({ step: 'failed', message: `Cannot run ${image}: ${messageOf(error)}` });
    } finally {
      // The button is about to disappear, and the focus should not get lost with it.
      if (document.activeElement === cancelRef.current) imageRef.current?.focus();
    }
  };

  const field = (name: keyof RunInput) => ({ id: `${id}-${name}`, value: input[name], readOnly: isBusy, spellCheck: false, autoComplete: 'off', onChange: (event: { target: { value: string } }) => setInput({ ...input, [name]: event.target.value }) });

  return (
    <section className="section" aria-labelledby={`${id}-title`}>
      <h2 id={`${id}-title`}>Run Image</h2>
      <form onSubmit={run} aria-busy={isBusy}>
        <div className="run">
          <input ref={imageRef} {...field('image')} aria-label="Image" placeholder="Image, for example nginx:alpine" aria-describedby={state.step === 'failed' ? `${id}-message` : undefined} />
          {/* With different keys, because otherwise React turns one button into the other. The click
              that cancels would then also submit the form, and start the pull again. */}
          {state.step === 'pulling' ? (
            <button key="cancel" ref={cancelRef} type="button" className="button secondary" onClick={() => abort.current?.abort()}>
              Cancel
            </button>
          ) : (
            <button key="run" type="submit" className="button" aria-disabled={isBusy}>
              Run
            </button>
          )}
        </div>
        {state.step === 'pulling' && <Pull image={image} progress={state.progress} />}
        {state.step === 'failed' && (
          <p id={`${id}-message`} role="alert" className="message error">
            <Icon name="error" />
            {state.message}
          </p>
        )}
        {state.step === 'warned' && (
          <p role="status" className="message">
            <Icon name="info" />
            {state.message}
          </p>
        )}
        <details>
          <summary>
            <Icon name="chevron" />
            Options
          </summary>
          <div className="options">
            <label htmlFor={`${id}-name`}>Container name</label>
            <input {...field('name')} placeholder="Random" />
            <label htmlFor={`${id}-ports`}>Ports</label>
            <input {...field('ports')} placeholder="8080:80" />
            <label htmlFor={`${id}-env`}>Environment variables</label>
            <textarea {...field('env')} rows={2} placeholder="NAME=value, one per line" />
            <label htmlFor={`${id}-command`}>Command</label>
            <input {...field('command')} placeholder="Image default" />
          </div>
        </details>
      </form>
    </section>
  );
}

function Pull({ image, progress: { layers, finished, fraction } }: { image: string; progress: PullProgress }) {
  return (
    <div className="pull">
      <progress value={fraction} aria-label={`Pulling ${image}`} />
      <p>
        Pulling {image}
        {layers > 0 && `: ${finished} of ${layers} layers, ${Math.floor(fraction * 100)}%`}
      </p>
    </div>
  );
}
