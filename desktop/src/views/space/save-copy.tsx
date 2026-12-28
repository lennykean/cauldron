// A copy of what goes for ever, as files in the Downloads folder.

import type { KeptThing } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useEffect, useRef, useState } from 'react';
import { useEngine, type Engine } from '../../model/engine.ts';
import { bytes } from '../../model/format.ts';
import { Button } from '../../ui/button.tsx';
import { saveAsFile } from '../timeline/files.ts';

type Saved = Pick<KeptThing, 'kind' | 'id' | 'names'>;

/** The question stays open meanwhile. */
export function SaveCopy({ things, small }: { things: readonly Saved[]; small?: boolean }) {
  const engine = useEngine();
  const [state, setState] = useState<{ bytes?: number; text?: string }>();
  const stop = useRef(new AbortController());
  useEffect(() => () => stop.current.abort(), []);
  const save = async () => {
    setState({ bytes: 0 });
    try {
      let before = 0;
      for (const thing of things) {
        let own = 0;
        await saveAsFile(await archiveOf(engine, thing, stop.current.signal), `${thing.names[0] ?? thing.id.slice(0, 12)}.tar`, (bytes) => setState({ bytes: before + (own = bytes) }));
        before += own;
      }
      setState({ text: 'Saved to Downloads' });
    } catch (error) {
      if (!stop.current.signal.aborted) setState({ text: `Not saved: ${messageOf(error)}` });
    }
  };
  return (
    <Button look="outlined" small={small} disabled={state?.bytes !== undefined} onClick={() => void save()}>
      {state?.bytes !== undefined ? `Saving, ${bytes(state.bytes)}` : (state?.text ?? 'Save Copy…')}
    </Button>
  );
}

function archiveOf({ docker, cauldron }: Engine, { kind, id, names }: Saved, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
  if (kind === 'volume') return cauldron.files.archive({ volume: id }, '/', { signal });
  if (kind === 'image') return docker.images.save(names[0] ?? id, { signal });
  return docker.containers.export(id, { signal });
}
