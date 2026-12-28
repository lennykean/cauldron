import { useEffect, useState } from 'react';
import type { ContainerSummary, FileEntry, Volume } from '@cauldron/api-client';
import { useHost } from '../../host/host.ts';
import { useEngine, useLists } from '../../model/engine.ts';
import { ago, bytes, plural, shortId } from '../../model/format.ts';
import { quote } from '../../model/run-options.ts';
import { isFolder, useFolder } from '../../model/use-folder.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { Empty } from '../../ui/empty.tsx';
import { GivenValue } from '../../ui/given-value.tsx';
import { Icon } from '../../ui/icon.tsx';
import { Labels, ownLabels } from '../../ui/labels.tsx';
import { showMenu } from '../../ui/menu.tsx';
import { Page, PageSection } from '../../ui/page.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { REPAIRED, Repaired } from '../../ui/repaired.tsx';
import { ContainerLinks } from '../container-links.tsx';
import styles from './volume.module.css';

export function VolumeView({ volume: name }: { volume: string }) {
  const host = useHost();
  const { volumes, containers, known } = useLists();
  const volume = volumes.find(({ Name }) => Name === name);
  const size = useSize(volume);
  const passwords = usePasswords(volume);
  const folder = useFolder({ volume: name }, '/');
  const openFiles = (path?: string) => host.do({ action: 'files', volume: name, ...(path && { path }) });
  const runShell = () => host.do({ action: 'open', view: 'run', params: { image: shellFor(name) } });
  // Docker makes up long names for volumes without one.
  const title = /^[0-9a-f]{64}$/.test(name) ? shortId(name) : name;
  useEffect(() => host.title(title), [host, title]);

  if (!volume) return known.has('volume') ? <Empty title={`No volume ${title}`}>Removed or renamed</Empty> : <Waiting />;
  const users = containers.filter((container) => mountOf(container, name));
  const labels = ownLabels(volume.Labels);
  const project = volume.Labels?.['com.docker.compose.project'];
  return (
    <Page
      title={title}
      actions={
        <>
          {!folder.unsupported && (
            <Button look="solid" icon="files" onClick={() => openFiles()}>
              Open Files
            </Button>
          )}
          <IconButton
            icon="more"
            label="More"
            onClick={(event) =>
              showMenu(
                [
                  { label: 'Open Shell', icon: 'terminal', run: runShell },
                  { label: 'Copy Name', icon: 'copy', run: () => host.do({ action: 'copy', text: name }) },
                  null,
                  { label: 'Remove…', icon: 'remove', disabled: users.length > 0 && 'In use', run: () => host.do({ action: 'remove', kind: 'volume', id: name }) },
                ],
                event.currentTarget,
              )
            }
          />
        </>
      }
      meta={
        <>
          {size !== undefined && (
            <Button link tip="Disk space, shown in Space" onClick={() => host.do({ action: 'open', view: 'space', params: { find: name } })}>
              {bytes(size)}
            </Button>
          )}
          {volume.CreatedAt && <span>Created {ago(Date.now() - Date.parse(volume.CreatedAt))}</span>}
          {project && <span>Project {project}</span>}
          {volume.Driver !== 'local' && <span>Driver {volume.Driver}</span>}
        </>
      }
      aside={
        <>
          {volume.Labels?.[REPAIRED] && (
            <PageSection title="Repaired">
              <Repaired labels={volume.Labels} />
            </PageSection>
          )}
          {Object.keys(passwords).length > 0 && (
            <PageSection title="Generated password" note="Still needed for this data">
              <Passwords passwords={passwords} />
            </PageSection>
          )}
          <PageSection title="Containers">
            <ContainerLinks
              containers={users}
              none="None"
              detail={(container) => {
                const { Destination, RW } = mountOf(container, name)!;
                return (
                  <span className={styles.mount}>
                    <code>{Destination}</code>
                    {!RW && ' read only'}
                  </span>
                );
              }}
            />
          </PageSection>
          {labels.length > 0 && (
            <PageSection title="Labels">
              <Labels labels={labels} />
            </PageSection>
          )}
        </>
      }
    >
      {folder.unsupported ? (
        <PageSection title="Files">
          <p className={styles.nothing}>This engine can’t show files</p>
          <Button look="outlined" icon="terminal" onClick={runShell}>
            Open Shell
          </Button>
        </PageSection>
      ) : (
        <PageSection title="Files">
          <Contents entries={folder.entries} error={folder.error} onOpen={openFiles} />
        </PageSection>
      )}
    </Page>
  );
}

/** Nobody has chosen these, so this is the only place that still has them when their container is gone. */
function Passwords({ passwords }: { passwords: Readonly<Record<string, string>> }) {
  return (
    <>
      {Object.entries(passwords).map(([name, value]) => (
        <p key={name} className={styles.password}>
          <code>{name}</code>
          <GivenValue name={name} value={value} className={styles.value} />
        </p>
      ))}
    </>
  );
}

function usePasswords(volume: Volume | undefined): Readonly<Record<string, string>> {
  const { cauldron } = useEngine();
  const [passwords, setPasswords] = useState<Readonly<Record<string, string>>>({});
  useEffect(() => {
    if (!volume) return;
    const stopped = new AbortController();
    // A real Docker does not have this.
    cauldron.keptPasswords({ signal: stopped.signal }).then((all) => setPasswords(all[volume.Name] ?? {}), () => {});
    return () => stopped.abort();
  }, [cauldron, volume]);
  return passwords;
}

/** The names of more would say no more about what it is. */
const MOST = 16;

/** The names at the top, which often say what wrote them: `PG_VERSION`, `ibdata1`. All else is in the explorer. */
function Contents({ entries, error, onOpen }: { entries: FileEntry[] | undefined; error: string | undefined; onOpen(path?: string): void }) {
  if (error) return <p className={styles.problem}>{error}</p>;
  if (!entries) return <Waiting />;
  if (entries.length === 0) return <p className={styles.nothing}>Empty</p>;
  const shown = entries.length > MOST + 1 ? entries.slice(0, MOST) : entries;
  const changed = Math.max(...entries.map(({ modified }) => modified));
  return (
    <>
      <ul className={styles.contents}>
        {shown.map((entry) => (
          <li key={entry.name}>
            <button type="button" onClick={() => onOpen(`/${entry.name}`)}>
              <Icon name={isFolder(entry) ? 'folder' : 'file'} />
              {entry.name}
            </button>
          </li>
        ))}
        {shown.length < entries.length && (
          <li>
            <Button link onClick={() => onOpen()}>
              {plural(entries.length - shown.length, 'more', 'more')}
            </Button>
          </li>
        )}
      </ul>
      {changed > 0 && <p className={styles.nothing}>Changed {ago(Date.now() - changed)}</p>}
    </>
  );
}

const mountOf = ({ Mounts }: ContainerSummary, volume: string) => (Mounts ?? []).find(({ Type, Name }) => Type === 'volume' && Name === volume);

const shellFor = (volume: string) => `docker run --rm -it -v ${quote(volume)}:/volume -w /volume alpine`;

/** Only Docker's overview of the disk has it. */
function useSize(volume: Volume | undefined): number | undefined {
  const { docker } = useEngine();
  const name = volume?.Name;
  const [size, setSize] = useState<number>();
  useEffect(() => {
    if (!name) return;
    const stopped = new AbortController();
    docker.diskUsage({ type: 'volume', signal: stopped.signal }).then(
      ({ Volumes }) => {
        const found = Volumes?.find(({ Name }) => Name === name)?.UsageData?.Size;
        setSize(found !== undefined && found >= 0 ? found : undefined);
      },
      // It is only nice to know.
      () => {},
    );
    return () => stopped.abort();
  }, [docker, name]);
  return size;
}
