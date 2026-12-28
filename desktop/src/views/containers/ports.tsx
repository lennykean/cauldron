import type { ContainerSummary } from '@cauldron/api-client';
import { Fragment } from 'react';
import { useHost } from '../../host/host.ts';
import { useOutside } from '../../model/engine.ts';
import { isWebsite, shownPorts, type Listening, type PublishedPort } from '../../model/ports.ts';
import { useListening } from '../../model/use-listening.ts';
import { toShow } from '../port-link.tsx';
import styles from './rows.module.css';

/** `3000, 8000, 5432`: those that a browser can show are links. */
export function Ports({ containers }: { containers: ContainerSummary[] }) {
  const outside = useOutside();
  return <PortList ports={useListening(shownPorts(containers, outside))} />;
}

/** With `start`, nothing answers there yet: whoever wants to see one starts the container with that. */
export function PortList({ ports, start }: { ports: (PublishedPort & Partial<Listening>)[]; start?: () => Promise<boolean> }) {
  return ports.map((port, i) => (
    <Fragment key={`${port.port} ${port.protocol}`}>
      {i > 0 && ', '}
      <Port port={port} start={start} />
    </Fragment>
  ));
}

function Port({ port, start }: { port: PublishedPort & Partial<Listening>; start: (() => Promise<boolean>) | undefined }) {
  const host = useHost();
  const { port: number, inside, protocol, isQuiet } = port;
  const isPage = !isQuiet && isWebsite(port);
  const place = `localhost:${number} → ${inside}${protocol === 'udp' ? '/udp' : ''}${isQuiet ? ', nothing listens' : ''}`;
  const about = start ? `Start and open localhost:${number}` : place;
  if (!isPage) {
    return (
      <span className={styles.other} data-tip={place}>
        {number}
      </span>
    );
  }
  return (
    <a
      href={`http://localhost:${number}/`}
      data-tip={about}
      onClick={(event) => {
        event.preventDefault();
        if (!start) return host.do(toShow(port));
        void start().then((runs) => runs && host.do(toShow(port)));
      }}
    >
      {number}
    </a>
  );
}
