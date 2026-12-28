// How other containers reach this one. In Docker's default network they do not know each other's names, which nobody
// expects, so this says the address that works now, and can put two containers into a network where the names work.

import type { ContainerSummary } from '@cauldron/api-client';
import { messageOf, nameOf } from '@cauldron/shared';
import { useHost } from '../../host/host.ts';
import { useEngine, useLists } from '../../model/engine.ts';
import { listed, type Project } from '../../model/items.ts';
import { connectionOf, CONNECTS, networksOf, partnersOf, type Joined } from '../../model/network.ts';
import type { PublishedPort } from '../../model/ports.ts';
import { Button } from '../../ui/button.tsx';
import { CopyButton } from '../../ui/copy.tsx';
import { showMenu } from '../../ui/menu.tsx';
import { Line } from './reach-line.tsx';
import styles from './rows.module.css';

interface FromContainersProps {
  container: ContainerSummary;
  /** The first one where something listens. */
  port: PublishedPort | undefined;
  projects: readonly Project[];
}

export function FromContainers({ container, port, projects }: FromContainersProps) {
  const host = useHost();
  const { docker } = useEngine();
  const { networks, containers } = useLists();
  const name = nameOf(container);
  const joined = networksOf(container, networks, containers);
  const { others, projects: open } = partnersOf(container, networks, containers, projects.map(({ name, environment }) => ({ name, compose: environment?.project ?? name })));

  const work = (what: string, change: () => Promise<unknown>) => void change().catch((error: unknown) => host.do({ action: 'notify', kind: 'error', text: `Cannot ${what}: ${messageOf(error)}` }));
  const connectTo = (other: ContainerSummary) =>
    work(`connect ${name} to ${nameOf(other)}`, async () => {
      const { network, isNew, missing } = connectionOf(container, other, networks);
      if (isNew) await docker.networks.create({ Name: network, Labels: { [CONNECTS]: 'true' } });
      for (const { Id } of missing) await docker.networks.connect(network, Id);
    });
  const leave = ({ network, others, isConnection }: Joined) =>
    work(`disconnect ${name}`, async () => {
      await docker.networks.disconnect(network, container.Id);
      // It was only there for the two.
      if (!isConnection || others.length > 1) return;
      for (const { Id } of others) await docker.networks.disconnect(network, Id);
      await docker.networks.remove(network);
    });
  const choose = (place: Element) =>
    showMenu(
      [
        ...others.map((other) => ({ label: nameOf(other), detail: other.Image, run: () => connectTo(other) })),
        ...(others.length > 0 && open.length > 0 ? [null] : []),
        ...open.map((project) => ({ label: project.name, detail: 'project', run: () => work(`connect ${name} to ${project.name}`, () => docker.networks.connect(project.network, container.Id)) })),
      ],
      place,
    );

  const inside = port ? `${name}:${port.inside}` : name;
  const button = others.length + open.length > 0 && (
    <Button link tip={joined.length > 0 ? undefined : `Then reachable as ${inside}`} onClick={({ currentTarget }) => choose(currentTarget)}>
      Connect to…
    </Button>
  );
  if (joined.length > 0) {
    return (
      <Line title="Network">
        <Address text={inside} />
        <span className={styles.soft}>{listed(joined.map(({ project, others, network }) => (project ?? (others.length > 0 ? listed(others.map(nameOf)) : network))))}</span>
        {joined.map((one) => (
          <Button key={one.network} link tip={`Leave the network ${one.network}`} onClick={() => leave(one)}>
            Disconnect{joined.length > 1 && ` from ${one.project ?? one.network}`}
          </Button>
        ))}
        {button}
      </Line>
    );
  }
  if (!port && !button) return null;
  return (
    <Line title="Network">
      {port && <Address text={`host.docker.internal:${port.port}`} />}
      {button}
    </Line>
  );
}

const Address = ({ text }: { text: string }) => (
  <span className={styles.address}>
    <strong className={styles.mono}>{text}</strong>
    <CopyButton small label={`Copy ${text}`} text={text} />
  </span>
);
