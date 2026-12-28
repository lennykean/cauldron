import { installedBridgeCommand, installedBridgePath } from '@cauldron/shared';
import { useEffect, useId, useMemo, useState } from 'react';
import { useHost } from '../../host/host.ts';
import { useCell } from '../../model/use-cell.ts';
import type { BridgeTarget, ViewParams } from '../../protocol.ts';
import { Button } from '../../ui/button.tsx';
import { Check } from '../../ui/field.tsx';
import styles from './bridge.module.css';
import { bridgeInstaller } from './installer-state.ts';

const platforms: Record<BridgeTarget, string> = {
  macos: 'macOS (.pkg)',
  'windows-x64': 'Windows x64 (.exe)',
  'linux-x64': 'Linux x64 (.tar.gz)',
  'linux-arm64': 'Linux ARM64 (.tar.gz)',
};

// The command, including the token prefix, uses the machine's shell even when downloading for another PC.
export const isWindows = navigator.userAgent.includes('Windows');

export function useBridgeLaunch(command: string, fromSettings?: ViewParams['bridge']) {
  const [choice, setChoice] = useState<ViewParams['bridge']>(fromSettings ?? {});
  useEffect(() => {
    if (fromSettings?.installedPath !== undefined) setChoice(fromSettings);
  }, [fromSettings]);

  function chooseDownload() {
    // A later choice made while the request was in flight takes precedence.
    setChoice(current => current === choice ? { installedPath: true } : current);
  }

  return {
    installedPath: choice.installedPath,
    command: choice.installedPath ? installedBridgeCommand(command, isWindows) : command,
    choice: <Check checked={!!choice.installedPath} onChange={installedPath => setChoice({ installedPath })}>Use installed path</Check>,
    installer: <Installer onLocalDownload={chooseDownload} />,
  };
}

function Installer({ onLocalDownload }: { onLocalDownload(): void }) {
  const host = useHost();
  const destination = useId();
  const setup = useMemo(() => bridgeInstaller(request => host.ask('bridgeInstaller', request)), [host]);
  const { phase, targets, target } = useCell(setup.state);
  const loading = phase === 'idle' || phase === 'loading';
  const requesting = phase === 'requesting';

  useEffect(() => { void setup.load(); }, [setup]);

  async function download() {
    if (await setup.download()) onLocalDownload();
  }

  return (
    <div className={styles.installer} aria-busy={loading || requesting}>
      <div className={styles.controls}>
        {targets.length > 0 && (
          <select aria-label="Platform" disabled={requesting} value={target ?? ''}
            onChange={event => setup.select(event.target.value as BridgeTarget)}>
            {!target && <option value="">Select platform</option>}
            {targets.map(value => <option key={value} value={value}>{platforms[value]}</option>)}
          </select>
        )}
        <Button look="outlined" icon="download" disabled={!target} aria-disabled={requesting || undefined}
          aria-describedby={target ? destination : undefined} onClick={download}>
          {requesting ? 'Downloading…' : phase === 'failed' ? 'Retry download' : 'Install Bridge…'}
        </Button>
        {loading && <span aria-live="polite">Loading…</span>}
        {phase === 'unavailable' && (
          <>
            <span role="alert">Installers unavailable.</span>
            <Button look="outlined" onClick={setup.load}>Retry list</Button>
          </>
        )}
        {phase === 'failed' && <span role="alert">Download failed.</span>}
      </div>
      {target && <span id={destination}>Destination <code>{installedBridgePath(target === 'windows-x64')}</code></span>}
      <div aria-live="polite">
        {phase === 'requested' && target && <InstallStep target={target} />}
      </div>
    </div>
  );
}

function InstallStep({ target }: { target: BridgeTarget }) {
  if (target === 'macos') return <>Open <code>cauldron-bridge-macos.pkg</code></>;
  if (target === 'windows-x64') return <>Run <code>cauldron-bridge-windows-x64.exe</code></>;
  return <>Extract archive → <code>./install.sh</code> (extracted folder)</>;
}
