import type { Environment } from '@cauldron/api-client';
import { useState } from 'react';
import { bytes, counted, took } from '../../model/format.ts';
import { picture } from '../../model/operations.ts';
import type { LinePlace } from '../../model/places.ts';
import { COMMON, type Setup, type SetupOutput } from '../../model/setup.ts';
import { Icon } from '../../ui/icon.tsx';
import { OutputBox } from '../containers/row-output.tsx';
import styles from './project.module.css';

interface RecordProps {
  environment: Environment;
  setup: Setup | undefined;
  output: SetupOutput | undefined;
  onFile(place: LinePlace): void;
}

/** What was done to make the project run, and how long it took. After a reload, only the times of the containers are left. */
export function Record({ environment, setup, output, onFile }: RecordProps) {
  const { containers } = environment;
  const [isOpen, setOpen] = useState(false);
  const stages = setup?.stages.filter(({ ended }) => ended !== undefined) ?? [];
  const images = setup?.images.filter(({ status }) => status === 'done') ?? [];
  const timed = containers.filter(({ took }) => took !== undefined);
  if (!stages.length && !images.length && !timed.length) return null;
  // Whoever only looks at the page still sees how long it took.
  const { took: whole } = environment;
  const common = output?.of(COMMON);
  return (
    <section className={styles.record}>
      <button type="button" aria-expanded={isOpen} onClick={() => setOpen(!isOpen)}>
        <Icon name={isOpen ? 'down' : 'right'} />
        Start log{whole !== null && whole >= 1000 && `, ${counted(whole)}`}
      </button>
      {isOpen && (
        <>
          <ul>
            {stages.map(({ step, text, started, ended }) => (
              <li key={`${step} ${started}`}>
                <span>{text}</span>
                <output>{ended! - started >= 50 && took(ended! - started)}</output>
              </li>
            ))}
            {images.map((image) => (
              <li key={image.id}>
                <span>Downloaded {image.name}</span>
                <output>{bytes(picture([image]).total)}</output>
              </li>
            ))}
            {timed.map((container) => (
              <li key={container.name}>
                <span>{container.name} ready</span>
                <output>{took(container.took!)}</output>
              </li>
            ))}
          </ul>
          {common && common.lines.length > 0 && <OutputBox lines={common} onFile={onFile} />}
        </>
      )}
    </section>
  );
}
