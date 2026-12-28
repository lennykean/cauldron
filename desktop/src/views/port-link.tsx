import { useHost } from '../host/host.ts';
import { isOnPc, type Outside } from '../model/bridge.ts';
import { useOutside } from '../model/engine.ts';
import { portWords, type PublishedPort } from '../model/ports.ts';
import type { Action } from '../protocol.ts';
import styles from './port-link.module.css';

/** What a click on a port does everywhere: what answers there comes next to where people are. */
export const toShow = ({ port }: Pick<PublishedPort, 'port'>, path = '/'): Action => ({ action: 'open', view: 'preview', params: { address: `http://localhost:${port}${path}` }, beside: true });

/** The second way: a tab of the browser, if cauldron-bridge has opened the port on this PC. */
export const toBrowse = ({ port, container }: PublishedPort, outside: Outside, path = '/'): Action | undefined =>
  isOnPc(outside, container.Id, port) ? { action: 'browse', address: `http://localhost:${port}${path}`, onPc: true } : undefined;

interface PortLinkProps {
  port: PublishedPort;
  text?: string;
  /** Where it is about the ports of this PC. */
  inBrowser?: boolean;
}

/** A published port, in the words of `-p`. A click shows what answers there. */
export function PortLink({ port, text = portWords(port), inBrowser = false }: PortLinkProps) {
  const host = useHost();
  const outside = useOutside();
  // Browsers cannot show anything else.
  if (port.protocol !== 'tcp') return <span>{text}</span>;
  const browse = inBrowser ? toBrowse(port, outside) : undefined;
  return (
    <a
      href={`http://localhost:${port.port}/`}
      className={styles.port}
      data-tip={`Open localhost:${port.port}${browse ? ' in the browser' : ''}`}
      onClick={(event) => {
        event.preventDefault();
        host.do(browse ?? toShow(port));
      }}
    >
      {text}
    </a>
  );
}
