// The way out for containers: how to start cauldron-bridge, what it opens on this PC, and what
// containers cannot reach.

import { useEffect, useMemo, useRef } from 'react';
import type { Refusal } from '@cauldron/api-client';
import { nameOf } from '@cauldron/shared';
import { useHost } from '../../host/host.ts';
import { hasOption, isTaken, optionFor, placeOf, reasonFor, refusals, stageOf, type Stage } from '../../model/bridge.ts';
import { computer } from '../../model/computer.ts';
import { useLists, useOutside } from '../../model/engine.ts';
import { ago } from '../../model/format.ts';
import { portWords, publishedPorts, type PublishedPort } from '../../model/ports.ts';
import { statusOf, type Status } from '../../model/status.ts';
import { useNow } from '../../model/use-now.ts';
import type { ViewParams } from '../../protocol.ts';
import { Button } from '../../ui/button.tsx';
import { Empty } from '../../ui/empty.tsx';
import { Page, PageSection } from '../../ui/page.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { StatusMark } from '../../ui/status.tsx';
import { Table, type Column } from '../../ui/table.tsx';
import { useWidth } from '../../ui/use-width.ts';
import { PortLink } from '../port-link.tsx';
import styles from './bridge.module.css';
import { useBridgeLaunch } from './installer.tsx';
import { Span } from './span.tsx';
import { Start } from './start.tsx';

const marks: Record<Stage, Status> = { off: 'exited', waiting: 'starting', stuck: 'failed', on: 'running' };
const words: Record<Stage, string> = { off: 'Off', waiting: 'Waiting', stuck: 'Not connected', on: 'On' };

export function BridgeView(params: ViewParams['bridge']) {
  const host = useHost();
  const outside = useOutside();
  const { containers } = useLists();
  const bridge = outside?.bridge ?? null;
  const stage = stageOf(bridge);
  const launch = useBridgeLaunch(host.bridgeCommand ?? `cauldron-bridge --origin ${outside?.origin}`, params);
  useEffect(() => host.title('cauldron-bridge'), [host]);

  if (outside === undefined) return <Waiting />;
  if (!outside?.origin) return <Empty title="Bridge unavailable" />;
  const turn = (on: boolean) => host.do({ action: 'bridge', on });
  const isAllowed = (refusal: Refusal) => {
    const option = optionFor(refusal);
    return !!option && hasOption(launch.command, option);
  };
  const refused = refusals(outside);
  // The engine forgets them when the bridge comes on. So it was started before the command had the option.
  const isOutdated = stage === 'on' && refused.some(isAllowed);
  return (
    <Page
      title="cauldron-bridge"
      meta={
        <span className={styles.state} data-stage={stage} role="status">
          <StatusMark status={marks[stage]} isSaid />
          {/* Whoever is at the address gets everything that containers send. */}
          {`${words[stage]}${bridge?.url ? ` at ${bridge.url}` : ''}`}
        </span>
      }
      actions={
        <>
          {stage === 'stuck' && (
            <Button look="solid" onClick={() => turn(true)}>
              Try Again
            </Button>
          )}
          <Button look={stage === 'off' ? 'solid' : 'outlined'} onClick={() => turn(stage === 'off')}>
            {stage === 'off' ? 'Turn On' : 'Turn Off'}
          </Button>
        </>
      }
    >
      <div className={styles.parts}>
        <Span stage={stage} />
        {stage !== 'on' && (
          <div className={styles.setup}>
            <p>The bridge allows internet access, localhost ports and approved private addresses.</p>
            {launch.installer}
          </div>
        )}
        {(stage === 'waiting' || stage === 'stuck' || isOutdated) && <Start launch={launch} origin={outside.origin} bridge={bridge} />}
        {stage === 'on' && <Ports ports={publishedPorts(containers)} />}
        <Refused refusals={refused} isAllowed={isAllowed} onAllow={(option) => host.do({ action: 'bridge', on: true, option })} />
      </div>
    </Page>
  );
}

/** From these widths on, the tables have the port inside, the reason and the time. */
const WITH_INSIDE = 340;
const WITH_REASON = 420;
const WITH_TIME = 560;

function Ports({ ports }: { ports: PublishedPort[] }) {
  const host = useHost();
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const columns: Column<PublishedPort>[] = [
    { id: 'address', label: 'Address', width: 'minmax(130px, 1.6fr)', cell: (port) => <Address port={port} /> },
    { id: 'container', label: 'Container', width: 'minmax(90px, 1fr)', cell: ({ container }) => nameOf(container) },
    ...(width >= WITH_INSIDE ? [{ id: 'inside', label: 'Port inside', width: '76px', right: true, cell: ({ inside }: PublishedPort) => inside }] : []),
  ];
  return (
    <div ref={box}>
      <PageSection title={`Ports on this ${computer}`}>
        {ports.length === 0 ? (
          <p className={styles.nothing}>
            None
          </p>
        ) : (
          <Table
            label={`Ports on this ${computer}`}
            noun="port"
            rows={ports}
            columns={columns}
            idOf={(port) => `${portWords(port)} ${port.container.Id}`}
            mark={({ container }) => <StatusMark status={statusOf(container)} />}
            onOpen={({ container }) => host.do({ action: 'open', view: 'container', params: { container: container.Id } })}
            tight
          />
        )}
      </PageSection>
    </div>
  );
}

function Address({ port }: { port: PublishedPort }) {
  const outside = useOutside();
  return (
    <>
      <PortLink inBrowser port={port} text={`localhost:${port.port}${port.protocol === 'tcp' ? '' : `/${port.protocol}`}`} />
      {isTaken(outside, port.container.Id, port.port, port.protocol) && <span className={styles.taken}>Port in use</span>}
    </>
  );
}

function Refused({ refusals, isAllowed, onAllow }: { refusals: Refusal[]; isAllowed(refusal: Refusal): boolean; onAllow(option: string): void }) {
  const host = useHost();
  const { containers } = useLists();
  const now = useNow();
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box);
  const names = useMemo(() => new Map(containers.map((container) => [container.Id, nameOf(container)])), [containers]);
  const allow = (refusal: Refusal) => {
    const option = optionFor(refusal);
    return (
      option &&
      !isAllowed(refusal) && (
        <button type="button" className={styles.allow} onClick={() => onAllow(option)}>
          Allow…
        </button>
      )
    );
  };
  const hasReasons = refusals.some(reasonFor);
  const columns: Column<Refusal>[] = [
    { id: 'address', label: 'Address', width: 'minmax(130px, 1.6fr)', cell: (refusal) => <span className={styles.place}>{placeOf(refusal)}</span> },
    { id: 'container', label: 'Container', width: 'minmax(70px, 1fr)', cell: ({ container }) => names.get(container) ?? container.slice(0, 12) },
    ...(width >= WITH_REASON && hasReasons ? [{ id: 'reason', label: '', width: 'minmax(80px, 1.5fr)', cell: (refusal: Refusal) => <>{reasonFor(refusal)} {allow(refusal)}</> }] : []),
    ...(width >= WITH_TIME ? [{ id: 'time', label: 'When', width: '90px', right: true, cell: ({ time }: Refusal) => ago(now - time) }] : []),
  ];
  return (
    <div ref={box}>
      {refusals.length > 0 && (
        <PageSection title="Not reached">
          <Table
            label="Not reached"
            noun="address"
            rows={refusals}
            columns={columns}
            idOf={({ container, host, port }) => `${container} ${host} ${port}`}
            mark={() => <LooseEnd />}
            onOpen={({ container }) => host.do({ action: 'open', view: 'container', params: { container, tab: 'logs' } })}
            tight
          />
        </PageSection>
      )}
    </div>
  );
}

/** A thread that ends in the open, as in the live view of the network. */
const LooseEnd = () => (
  <svg className={styles.loose} width="12" height="10" viewBox="0 0 12 10" aria-hidden>
    <path d="M0 2.2C2.6 6.4 4.8 6.6 7.4 5.6" />
    <circle cx="9.8" cy="4.8" r="1.1" />
  </svg>
);
