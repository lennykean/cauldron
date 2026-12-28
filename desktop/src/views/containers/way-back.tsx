// Below a container that does not run since somebody has changed its variables or ports.

import type { ContainerSummary } from '@cauldron/api-client';
import { useHost } from '../../host/host.ts';
import { changedWords } from '../../model/changing.ts';
import { useContainer } from '../../model/use-container.ts';
import { Button } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import styles from './rows.module.css';
import { useWayBack } from './use-way-back.ts';

export function WayBack({ container }: { container: ContainerSummary }) {
  const host = useHost();
  const { isDoing, back } = useWayBack(container);
  const { details } = useContainer(container.Id);
  return (
    <p className={classes(styles.below, styles.question)}>
      <span>Not running since you changed {changedWords(container.Changed!, details?.State.Error)}.</span>
      <Button small look="solid" disabled={isDoing} onClick={() => void back()}>
        Restore Old Values
      </Button>
      <Button small look="outlined" disabled={isDoing} onClick={() => host.do({ action: 'open', view: 'change', params: { container: container.Id } })}>
        Edit…
      </Button>
    </p>
  );
}
