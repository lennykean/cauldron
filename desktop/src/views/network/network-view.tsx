import { useEffect, useMemo, useState } from 'react';
import type { ContainerSummary, Network } from '@cauldron/api-client';
import { messageOf, nameOf } from '@cauldron/shared';
import { useHost } from '../../host/host.ts';
import { useEngine, useLists } from '../../model/engine.ts';
import { ago, shortId } from '../../model/format.ts';
import { isBuiltIn, listeningPorts, membersOf, type Member } from '../../model/network.ts';
import { statusOf } from '../../model/status.ts';
import { useDetails } from '../../model/use-details.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { Empty } from '../../ui/empty.tsx';
import { Labels, ownLabels } from '../../ui/labels.tsx';
import { showMenu } from '../../ui/menu.tsx';
import { Page, PageSection } from '../../ui/page.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { StatusMark } from '../../ui/status.tsx';
import { Table, type Column } from '../../ui/table.tsx';
import styles from './network.module.css';

export function NetworkView({ network: wanted }: { network: string }) {
  const host = useHost();
  const { docker } = useEngine();
  const { networks, containers, known } = useLists();
  const network = networks.find(({ Id, Name }) => Name === wanted || Id === wanted) ?? networks.find(({ Id }) => Id.startsWith(wanted));
  const inside = useMemo(() => (network ? containers.filter(({ NetworkSettings }) => NetworkSettings.Networks[network.Name]) : []), [network, containers]);
  const details = useDetails(inside);
  const listening = useListening(inside);
  const members = useMemo(() => (network ? membersOf(network, inside, details, listening) : []), [network, inside, details, listening]);
  useEffect(() => {
    if (network) host.title(network.Name);
  }, [host, network?.Name]);

  if (!network) return known.has('network') ? <Empty title={`No network ${wanted}`}>Removed or renamed</Empty> : <Waiting />;
  const builtIn = isBuiltIn(network);
  const complete = known.has('container');
  const [config] = network.IPAM?.Config ?? [];
  const labels = ownLabels(network.Labels);
  const project = network.Labels?.['com.docker.compose.project'];

  const attempt = (what: string, work: Promise<unknown>) => void work.catch((error) => host.do({ action: 'notify', kind: 'error', text: `Cannot ${what}: ${messageOf(error)}` }));
  const connect = (container: ContainerSummary) => attempt(`connect ${nameOf(container)}`, docker.networks.connect(network.Id, container.Id));
  const disconnect = (container: ContainerSummary) => attempt(`disconnect ${nameOf(container)}`, docker.networks.disconnect(network.Id, container.Id));
  const others = containers.filter((container) => !inside.includes(container) && !container.NetworkSettings.Networks.host && !container.NetworkSettings.Networks.none);

  return (
    <Page
      title={network.Name}
      actions={
        <>
          {!['host', 'none'].includes(network.Name) && (
            <Button
              look="outlined"
              icon="link"
              disabled={others.length === 0}
              tip={complete && others.length === 0 ? 'All containers are connected' : undefined}
              onClick={(event) => showMenu(others.map((container) => ({ label: nameOf(container), icon: 'container', run: () => connect(container) })), event.currentTarget)}
            >
              Connect…
            </Button>
          )}
          <IconButton
            icon="more"
            label="More"
            onClick={(event) =>
              showMenu(
                [
                  { label: 'Copy Name', icon: 'copy', run: () => host.do({ action: 'copy', text: network.Name }) },
                  { label: 'Copy ID', icon: 'copy', detail: shortId(network.Id), run: () => host.do({ action: 'copy', text: network.Id }) },
                  null,
                  {
                    label: 'Remove…',
                    icon: 'remove',
                    disabled: builtIn ? 'Built in' : members.length > 0 && 'In use',
                    run: () => host.do({ action: 'remove', kind: 'network', id: network.Id }),
                  },
                ],
                event.currentTarget,
              )
            }
          />
        </>
      }
      meta={
        <>
          {config?.Subnet && <span>{config.Subnet}</span>}
          {config?.Gateway && <span>Gateway {config.Gateway}</span>}
          {network.Internal && <span>Internal</span>}
          {project && <span>Project {project}</span>}
          {!builtIn && <span>Created {ago(Date.now() - Date.parse(network.Created))}</span>}
        </>
      }
      aside={
        labels.length > 0 && (
          <PageSection title="Labels">
            <Labels labels={labels} />
          </PageSection>
        )
      }
    >
      <PageSection title="Containers" note={members.length > 0 && noteFor(network)}>
        {members.length === 0 ? (
          <p className={styles.nothing}>{complete && 'None'}</p>
        ) : (
          <Members members={members} onDisconnect={network.Name === 'host' || network.Name === 'none' ? undefined : disconnect} />
        )}
      </PageSection>
    </Page>
  );
}

function noteFor({ Name }: Network): string {
  if (Name === 'none') return 'No network access';
  if (Name === 'host') return 'Shares the network of the machine';
  // In all others, a name works, and the list shows it.
  return Name === 'bridge' ? 'By address, not by name' : '';
}

function Members({ members, onDisconnect }: { members: Member[]; onDisconnect?(container: ContainerSummary): void }) {
  const host = useHost();
  const columns: Column<Member>[] = [
    { id: 'name', label: 'Name', width: 'minmax(130px, 1fr)', sort: ({ container }) => nameOf(container), cell: ({ container }) => <span className={styles.name}>{nameOf(container)}</span> },
    { id: 'reach', label: 'Host name', width: 'minmax(150px, 1.4fr)', cell: (member) => <Reach member={member} /> },
    { id: 'address', label: 'Address', width: '110px', sort: ({ address }) => address, cell: ({ address }) => <code>{address}</code> },
  ];
  return (
    <Table
      label="Containers"
      noun="container"
      rows={members}
      columns={columns}
      idOf={({ container }) => container.Id}
      onOpen={({ container }) => host.do({ action: 'open', view: 'container', params: { container: container.Id } })}
      mark={({ container }) => <StatusMark status={statusOf(container)} />}
      actions={({ container }) => onDisconnect && <IconButton icon="close" label="Disconnect" onClick={() => onDisconnect(container)} />}
    />
  );
}

/** What to write into the configuration of another container, for example `db:5432`. */
function Reach({ member: { container, names, address, ports } }: { member: Member }) {
  const host = useHost();
  const [copied, setCopied] = useState<string>();
  const [name = address, ...more] = names;
  if (!name || container.State !== 'running') return null;
  const places = ports.length > 0 ? ports.map((port) => `${name}:${port}`) : [name];
  const copy = (text: string) => {
    host.do({ action: 'copy', text });
    setCopied(text);
    setTimeout(() => setCopied(undefined), 1200);
  };
  return (
    <span className={styles.reach}>
      {places.map((place) => (
        <button key={place} type="button" data-tip={copied === place ? 'Copied' : 'Copy'} onClick={() => copy(place)}>
          <code>{place}</code>
        </button>
      ))}
      {more.length > 0 && <span className={styles.also}>also {more.join(', ')}</span>}
    </span>
  );
}

/** The ports that programs wait on, now and then. They seldom change. */
function useListening(containers: ContainerSummary[]): ReadonlyMap<string, number[]> {
  const { cauldron } = useEngine();
  const [ports, setPorts] = useState<ReadonlyMap<string, number[]>>(new Map());
  useEffect(() => {
    const stopped = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      try {
        const next = listeningPorts(await cauldron.machine({ signal: stopped.signal }));
        setPorts((last) => (JSON.stringify([...last]) === JSON.stringify([...next]) ? last : next));
        timer = setTimeout(look, 3000);
      } catch {
        // A real Docker does not know this. Then the image has to say it.
      }
    };
    void look();
    return () => {
      stopped.abort();
      clearTimeout(timer);
    };
  }, [cauldron, containers]);
  return ports;
}
