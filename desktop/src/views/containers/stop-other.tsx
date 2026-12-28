import { messageOf } from '@cauldron/shared';
import { useState } from 'react';
import { useHost } from '../../host/host.ts';
import { otherStop, type EndingWish } from '../../model/ending.ts';
import { useEngine, useLists } from '../../model/engine.ts';
import { Button } from '../../ui/button.tsx';
import { useEnding } from './ending-question.tsx';

type StopProps = { name: string } & ({ project: string } | { port: string; disabled?: boolean; onStopped(): void });

export function StopOther(props: StopProps) {
  const { containers } = useLists();
  const wish = otherStop(containers, props.name, props);
  if (!wish) return null;
  const id = wish.containers[0]!.Id;
  return <StopButton key={id} id={id} wish={wish} target={props} />;
}

function StopButton({ id, wish, target }: { id: string; wish: EndingWish; target: StopProps }) {
  const host = useHost();
  const { docker } = useEngine();
  const { ask, question, isBusy } = useEnding();
  const [isStopping, setStopping] = useState(false);
  const stop = () => ask(wish, () => {
    setStopping(true);
    docker.containers
      .stop(id)
      .then('port' in target ? target.onStopped : undefined, (error) => host.do({ action: 'notify', kind: 'error', text: `Cannot stop ${wish.name}: ${messageOf(error)}` }))
      .finally(() => setStopping(false));
  });
  const disabled = isBusy || isStopping || !!question;
  return (
    <>
      {'port' in target ? (
        <Button look="solid" small aria-label={`Stop and Retry (${wish.name})`} disabled={disabled || target.disabled} onClick={stop}>
          Stop and Retry
        </Button>
      ) : (
        <Button link aria-label={`Stop ${wish.name}`} disabled={disabled} onClick={stop}>
          Stop
        </Button>
      )}
      {question}
    </>
  );
}
