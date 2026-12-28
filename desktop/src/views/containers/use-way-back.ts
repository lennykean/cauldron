// The old variables and ports of a container that does not run with the new ones.

import type { ContainerSummary } from '@cauldron/api-client';
import { messageOf, nameOf } from '@cauldron/shared';
import { useState } from 'react';
import { useHost } from '../../host/host.ts';
import { useEngine } from '../../model/engine.ts';

export function useWayBack(container: ContainerSummary): { isDoing: boolean; back(): Promise<void> } {
  const host = useHost();
  const { cauldron } = useEngine();
  const [isDoing, setDoing] = useState(false);
  const back = async () => {
    setDoing(true);
    try {
      await cauldron.changeContainerBack(container.Id);
    } catch (error) {
      host.do({ action: 'notify', kind: 'error', text: `Cannot change ${nameOf(container)} back: ${messageOf(error)}` });
    } finally {
      setDoing(false);
    }
  };
  return { isDoing, back };
}
