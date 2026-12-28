// Whoever comes back finds some containers off that ran before. This says why, and starts them all.

import type { ContainerSummary } from '@cauldron/api-client';
import { messageOf, startContainer } from '@cauldron/shared';
import { useState } from 'react';
import { useHost } from '../../host/host.ts';
import { offInShort, offWords } from '../../model/after-closing.ts';
import { useEngine } from '../../model/engine.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { FootLine } from './foot-line.tsx';

export function OffLine({ off, onRead }: { off: readonly ContainerSummary[]; onRead(): void }) {
  const host = useHost();
  const { docker, cauldron } = useEngine();
  const [isStarting, setStarting] = useState(false);
  const startAll = async () => {
    setStarting(true);
    try {
      // One after the other: if there is no room for all, the last ones say so, and the first ones run.
      for (const { Id, Labels } of off) await startContainer({ docker, cauldron }, { Id, Labels });
    } catch (error) {
      host.do({ action: 'notify', kind: 'error', text: `Cannot start them all: ${messageOf(error)}` });
    }
    setStarting(false);
  };
  return (
    <FootLine label="Off since Cauldron closed" icon="info" text={offInShort(off)} whole={offWords(off)}>
      <Button link disabled={isStarting} onClick={() => void startAll()}>
        Start
      </Button>
      <IconButton icon="close" small label="Dismiss" onClick={onRead} />
    </FootLine>
  );
}
