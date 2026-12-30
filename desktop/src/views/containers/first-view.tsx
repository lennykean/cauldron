import type { EnvironmentTemplate } from '@cauldron/api-client';
import { NEEDS_DOWNLOAD } from '@cauldron/shared';
import type { ReactNode } from 'react';
import { roomOf } from '../../../../extension/container-tools/src/room-words.ts';
import { useHost } from '../../host/host.ts';
import { computer } from '../../model/computer.ts';
import { useRecorder } from '../../model/engine.ts';
import { resourceUsage, storageUsage } from '../../model/environment.ts';
import { bytes } from '../../model/format.ts';
import { useCell } from '../../model/use-cell.ts';
import { Button } from '../../ui/button.tsx';
import { showMenu, type MenuEntry } from '../../ui/menu.tsx';
import styles from './containers.module.css';
import type { SortBy } from './use-order.ts';

export const ENTER_KEYS = `↵ Open · ${computer === 'Mac' ? '⌘' : 'Ctrl+'}↵ New tab`;

interface FirstOffersProps {
  /** Only writes the name of an image into the field, so that somebody has seen how it is done the next time. */
  onImage: ((image: string) => void) | undefined;
  onRun(): void;
  onClone: (() => void) | undefined;
  /** Undefined if the engine cannot take files. */
  onCompose: { choose(): void; paste(): void } | undefined;
  templates: readonly EnvironmentTemplate[];
  onFolder: ((customize: boolean) => void) | undefined;
  onTemplate(template: EnvironmentTemplate): void;
  onExamples: (() => void) | undefined;
}

const IMAGES = ['postgres', 'nginx', 'redis', 'python'];

/** Direct shortcuts. The menu always lists all templates. */
const TEMPLATES = 4;

export const templateEntries = (templates: readonly EnvironmentTemplate[], onTemplate: (template: EnvironmentTemplate) => void): MenuEntry[] =>
  templates.map((template) => ({ label: template.title, detail: template.text, icon: 'create', run: () => onTemplate(template) }));

export function FirstOffers({ onImage, onRun, onClone, onCompose, templates, onFolder, onTemplate, onExamples }: FirstOffersProps) {
  const host = useHost();
  return (
    <>
      <div className={styles.groups}>
        {(templates.length > 0 || onFolder || onClone) && (
          <section aria-labelledby="development">
            <h2 id="development">Development</h2>
            {templates.length > 0 && (
              <>
                <Button look="solid" icon="create" aria-haspopup="menu" onClick={({ currentTarget }) => showMenu(templateEntries(templates, onTemplate), currentTarget)}>
                  Create Environment
                </Button>
                <div className={styles.links}>
                  {templates.slice(0, TEMPLATES).map((template) => (
                    <Button key={template.id} link tip={template.text || undefined} onClick={() => onTemplate(template)}>
                      {template.title}{template.text === NEEDS_DOWNLOAD && <span> · {NEEDS_DOWNLOAD}</span>}
                    </Button>
                  ))}
                </div>
              </>
            )}
            {onFolder && (
              <div className={styles.choice}>
                <Button link icon="files" onClick={() => onFolder(false)}>Open Folder</Button>
                <Button link aria-label="Customize folder" onClick={() => onFolder(true)}>Customize…</Button>
              </div>
            )}
            {onClone && <Button link icon="clone" onClick={onClone}>Clone Repository</Button>}
          </section>
        )}
        <section aria-labelledby="containers">
          <h2 id="containers">Containers</h2>
          <Button link icon="start" onClick={onRun}>Run Container from Image</Button>
          {onImage && (
            <div className={styles.links}>
              {IMAGES.map((image) => (
                <Button key={image} link onClick={() => onImage(image)}>
                  {image}
                </Button>
              ))}
            </div>
          )}
          {onCompose && (
            <div className={styles.choice}>
              <Button link icon="image" onClick={onCompose.choose}>Run Compose File</Button>
              <Button link aria-label="Paste Compose file" onClick={onCompose.paste}>Paste…</Button>
            </div>
          )}
          <Button link icon="search" onClick={() => host.do({ action: 'open', view: 'pull', params: {} })}>Browse Images</Button>
          {onExamples && <Button link icon="container" onClick={onExamples}>Examples</Button>}
        </section>
      </div>
      <WhatIsHere />
    </>
  );
}

const spaceTip = (isPrivate: boolean) => (isPrivate ? 'Files are lost when the private window closes.' : 'Open Space');

function WhatIsHere() {
  const host = useHost();
  const picture = useCell(useRecorder().calm);
  const usage = resourceUsage(picture);
  const space = picture?.machine.space;
  if (!usage) return <p className={styles.here} />;
  const tip = spaceTip(space?.place === 'memory');
  return (
    <p className={styles.here}>
      CPU {usage.cpu} · Memory {usage.memory}
      {space && (
        <>
          {' · '}
          <Button link tip={tip} aria-description={tip} onClick={() => host.do({ action: 'open', view: 'space', params: {} })}>
            {bytes(space.used)} used
          </Button>
        </>
      )}
    </p>
  );
}

export function Facts({ onSort }: { onSort(by: SortBy): void }) {
  const host = useHost();
  const picture = useCell(useRecorder().calm);
  const usage = resourceUsage(picture);
  if (!usage) return <span className={styles.facts} />;
  const space = picture?.machine.space;
  const disk = storageUsage(space, false);
  const isPrivate = space?.place === 'memory';
  return (
    <span className={styles.facts}>
      <Fact tip="Sort by CPU" onClick={() => onSort('cpu')}>
        CPU <span>{usage.cpu}</span>
      </Fact>
      <Fact tip="Sort by memory" onClick={() => onSort('memory')}>
        Memory <span>{usage.memory}</span>
      </Fact>
      {space && disk && (
        <Fact isTight={roomOf(space, 'enough') !== 'enough' || isPrivate} tip={spaceTip(isPrivate)} onClick={() => host.do({ action: 'open', view: 'space', params: {} })}>
          <span>{disk.amount}</span> {isPrivate ? 'space, private window' : space.isDiskFull ? 'space, disk full' : 'space'}
        </Fact>
      )}
    </span>
  );
}

interface FactProps {
  children: ReactNode;
  isTight?: boolean;
  tip: string;
  onClick(): void;
}

function Fact({ children, isTight, tip, onClick }: FactProps) {
  return (
    <button type="button" data-tip={tip} aria-description={tip} data-tight={isTight ? '' : undefined} onClick={onClick}>
      {children}
    </button>
  );
}
