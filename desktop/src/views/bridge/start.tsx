// How to start cauldron-bridge. The command has a token that the page has made, so nobody has to copy
// one from the terminal.

import { useEffect, useState } from 'react';
import type { Bridge } from '@cauldron/api-client';
import { readBridgeAddress } from '@cauldron/shared';
import { useHost } from '../../host/host.ts';
import { stageOf } from '../../model/bridge.ts';
import { computer } from '../../model/computer.ts';
import { Button } from '../../ui/button.tsx';
import { Field, Labeled } from '../../ui/field.tsx';
import { PageSection } from '../../ui/page.tsx';
import styles from './bridge.module.css';
import { isWindows, type useBridgeLaunch } from './installer.tsx';

export function Start({ launch, origin, bridge }: { launch: ReturnType<typeof useBridgeLaunch>; origin: string; bridge: Bridge | null }) {
  const stage = stageOf(bridge);
  if (stage === 'on') {
    return (
      <PageSection title="Restart Bridge">
        <div className={styles.start}>
          <p>Stop Bridge <kbd>Ctrl+C</kbd></p>
          {launch.choice}
          <Command text={launch.command} />
        </div>
      </PageSection>
    );
  }
  if (bridge?.problem === 'wrongToken') {
    return (
      <PageSection title="Wrong token">
        <div className={styles.start}>
          <Token />
          {launch.choice}
          <Command text={launch.command} look="outlined" />
        </div>
      </PageSection>
    );
  }
  return (
    <PageSection title={isWindows ? 'PowerShell' : `${computer} terminal`}>
      <div className={styles.start}>
        {stage === 'stuck' && <p>{bridge?.message}</p>}
        {launch.choice}
        <Command text={launch.command} />
        {!isLocal(origin) && <p>Local network permission allows access to programs on this {computer}.</p>}
        <details>
          <summary>Already running</summary>
          <Token />
        </details>
      </div>
    </PageSection>
  );
}

/** Chrome lets a page from this PC reach it. All others need a permission. */
function isLocal(origin: string): boolean {
  const hostname = URL.parse(origin)?.hostname ?? '';
  return /(^|\.)localhost$|^127\./.test(hostname);
}

function Command({ text, look = 'solid' }: { text: string; look?: 'solid' | 'outlined' }) {
  const host = useHost();
  const [copied, setCopied] = useState(false);
  useEffect(() => setCopied(false), [text]);
  // The token is long, and nobody has to read it.
  const [, before = '', secret = '', rest = text] = /^(\S*CAULDRON_BRIDGE_TOKEN=)(\S+)(.*)$/s.exec(text) ?? [];
  return (
    <div className={styles.command}>
      <code>
        <span>
          {before}
          {secret}
        </span>
        {rest}
      </code>
      <Button
        look={look}
        icon={copied ? 'check' : 'copy'}
        onClick={() => {
          host.do({ action: 'copy', text });
          setCopied(true);
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
}

/** For a bridge that has made its own token. */
function Token() {
  const host = useHost();
  const [text, setText] = useState('');
  const [problem, setProblem] = useState<string>();
  const connect = () => {
    const address = readBridgeAddress(text);
    if (!address) return setProblem('At least 16 characters');
    host.do({ action: 'bridge', on: true, address });
    // Nobody else needs to see it.
    setText('');
  };
  return (
    <div className={styles.token}>
      <Labeled label="Token" problem={problem}>
        <Field
          mono
          aria-label="Token"
          value={text}
          problem={problem}
          onChange={(next) => {
            setText(next);
            setProblem(undefined);
          }}
          onKeyDown={({ key }) => key === 'Enter' && connect()}
        />
      </Labeled>
      <Button look="outlined" disabled={!text.trim()} onClick={connect}>
        Connect
      </Button>
    </div>
  );
}
