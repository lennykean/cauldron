import type { ContainerSummary } from '@cauldron/api-client';
import { attachList, nameOf } from '@cauldron/shared';
import type { ReactNode } from 'react';
import { useHost } from '../host/host.ts';
import { useLists } from '../model/engine.ts';
import { statusOf } from '../model/status.ts';
import { StatusMark } from '../ui/status.tsx';
import styles from './container-links.module.css';

/** The containers that use something. Each of them leads to its own view. */
export function ContainerLinks({ containers, none, detail }: { containers: ContainerSummary[]; none: string; detail?(container: ContainerSummary): ReactNode }) {
  const host = useHost();
  const { known } = useLists();
  if (containers.length === 0) return <p className={styles.none}>{known.has('container') && none}</p>;
  return (
    <ul ref={attachLinks} className={styles.list}>
      {containers.map((container) => (
        <li key={container.Id}>
          <a data-row={container.Id} href="#" onClick={(event) => (event.preventDefault(), host.do({ action: 'open', view: 'container', params: { container: container.Id } }))}>
            <StatusMark status={statusOf(container)} />
            {nameOf(container)}
          </a>
          {detail?.(container)}
        </li>
      ))}
    </ul>
  );
}

const attachLinks = (element: HTMLElement | null) => attachList(element);
