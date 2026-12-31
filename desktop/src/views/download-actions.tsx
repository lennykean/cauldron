import { openedIn } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useState, type ReactNode } from 'react';
import { useHost } from '../host/host.ts';
import { useEngine, useOutside } from '../model/engine.ts';
import { needsRegistryRoute } from '../model/making.ts';
import { Button } from '../ui/button.tsx';
import { readHomeDefaults } from './settings/home-defaults.ts';

/** Once the bridge connects, the original retry button works again. */
export function DownloadActions({ text, children }: { text?: string; children?: ReactNode }) {
  return needsRegistryRoute(text) ? <Offline>{children}</Offline> : children;
}

function Offline({ children }: { children?: ReactNode }) {
  const host = useHost();
  const { cauldron } = useEngine();
  const [creating, setCreating] = useState(false);
  const canPull = useOutside()?.canPull;
  if (canPull) return children;
  // A failed environment may already hold files. Make a fresh one and leave those files alone.
  const begin = async () => {
    setCreating(true);
    try {
      const home = await readHomeDefaults(cauldron);
      const environment = await openedIn(await cauldron.environments.create({ from: { template: 'terminal' }, home }));
      host.do({ action: 'work', environment: environment.name });
    } catch (error) {
      host.do({ action: 'notify', kind: 'error', text: messageOf(error) });
    } finally {
      setCreating(false);
    }
  };
  return (
    <>
      {canPull === false && <Button small look="solid" onClick={() => host.do({ action: 'bridge', on: true })}>Turn On Bridge</Button>}
      <Button small look={canPull === false ? 'outlined' : 'solid'} disabled={creating} onClick={begin}>Use built-in Linux</Button>
    </>
  );
}
