import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ContainerDetails, ImageDetails } from '@cauldron/api-client';
import { useHost } from '../../host/host.ts';
import { useEngine } from '../../model/engine.ts';
import { exactTime, memory, percent, plural, shortId, time } from '../../model/format.ts';
import { commandText, fromContainer, leftOut, quote, sourceOf } from '../../model/run-options.ts';
import { Button } from '../../ui/button.tsx';
import { CopyButton } from '../../ui/copy.tsx';
import { Icon } from '../../ui/icon.tsx';
import { REPAIRED, Repaired } from '../../ui/repaired.tsx';
import { Rows } from '../../ui/rows.tsx';
import styles from './configuration.module.css';

export function ConfigurationTab({ details }: { details: ContainerDetails }) {
  const host = useHost();
  const image = useImage(details.Image);
  const [raw, setRaw] = useState(false);
  const { Config, HostConfig, State, Mounts, NetworkSettings } = details;
  const command = useMemo(() => commandText(fromContainer(details, image ?? undefined)), [details, image]);
  const missing = useMemo(() => leftOut(details, image ?? undefined), [details, image]);
  const json = useMemo(() => JSON.stringify(details, null, 2), [details]);
  // Until the image is known, everything would look like a change to it.
  if (image === undefined) return null;

  if (raw) {
    return (
      <div className={styles.tab}>
        <div className={styles.raw}>
          <Button icon="back" onClick={() => setRaw(false)}>
            Configuration
          </Button>
          <CopyButton label="Copy JSON" text={json} />
        </div>
        <pre className={styles.json}>{json}</pre>
      </div>
    );
  }
  const policy = HostConfig.RestartPolicy;
  const ports = Object.entries(NetworkSettings.Ports ?? {});
  const labels = Object.entries(Config.Labels ?? {}).filter(([name]) => !name.startsWith(REPAIRED));
  const given = labels.filter(([name, value]) => name.startsWith('com.docker.compose.') || image?.Config.Labels?.[name] === value);
  return (
    <div className={styles.tab}>
      <Section title="Command" note={command && missing.length > 0 ? `Without ${list(missing)}` : undefined}>
        {command ? (
          <div className={styles.shell}>
            <pre>{command}</pre>
            <CopyButton label="Copy Command" text={command} />
          </div>
        ) : <span className={styles.faint}>Unsupported {list(missing)}</span>}
      </Section>

      <Section title="Program">
        <Rows
          rows={[
            ['Command', <code key="c">{[details.Path, ...details.Args].map(quote).join(' ')}</code>],
            ['Working directory', Config.WorkingDir && <code>{Config.WorkingDir}</code>],
            ['User', <code key="u">{Config.User || 'root'}</code>],
            ['Terminal', Config.Tty && 'Yes'],
            ['Restart policy', policy?.Name && policy.Name !== 'no' ? restartWords(policy) : 'Never'],
            ['Restarted', details.RestartCount > 0 && plural(details.RestartCount, 'time')],
          ]}
        />
      </Section>

      {State.Health && Config.Healthcheck?.Test && (
        <Section title="Health check">
          <Rows
            rows={[
              ['Command', <code key="c">{testOf(Config.Healthcheck.Test)}</code>],
              ['Interval', seconds(Config.Healthcheck.Interval, 30)],
              ['Retries', Config.Healthcheck.Retries || 3],
            ]}
          />
          <ol className={styles.checks}>
            {(State.Health.Log ?? []).toReversed().map(({ Start, ExitCode, Output }) => (
              <li key={Start} data-bad={ExitCode !== 0 || undefined}>
                <Icon name={ExitCode === 0 ? 'check' : 'error'} size={14} />
                <time>{exactTime(Date.parse(Start), false)}</time>
                <code>{Output.trim() || (ExitCode === 0 ? 'Good' : `Exit code ${ExitCode}`)}</code>
              </li>
            ))}
          </ol>
        </Section>
      )}

      <Section title="Environment">
        <Environment own={Config.Env ?? []} inherited={image?.Config.Env ?? []} />
      </Section>

      {ports.length > 0 && (
        <Section title="Ports">
          <Rows
            rows={ports.map(([port, bindings]) => [
              <code key="p">{port}</code>,
              bindings?.length ? (
                bindings.map(({ HostIp, HostPort }) => (
                  <code key={`${HostIp}${HostPort}`} className={styles.item}>{`${HostIp?.includes(':') ? `[${HostIp}]` : HostIp || '0.0.0.0'}:${HostPort}`}</code>
                ))
              ) : (
                <span className={styles.faint}>Not published</span>
              ),
            ])}
          />
        </Section>
      )}

      {Config.Labels?.[REPAIRED] && (
        <Section title="Repaired">
          <Repaired labels={Config.Labels} />
        </Section>
      )}

      <Section title="Volumes">
        {Mounts.length === 0 && <p className={styles.faint}>None. Files are lost with the container.</p>}
        <Rows
          rows={Mounts.map((mount) => [
            <code key="d">{mount.Destination}</code>,
            <>
              {mount.Type === 'volume' && mount.Name ? (
                <>
                  <a href="#" onClick={(event) => (event.preventDefault(), host.do({ action: 'open', view: 'volume', params: { volume: mount.Name! } }))}>
                    {/^[0-9a-f]{64}$/.test(mount.Name) ? shortId(mount.Name) : mount.Name}
                  </a>
                  {/* Only one file or folder of it. */}
                  <code>{sourceOf(mount, details).slice(mount.Name.length)}</code>
                </>
              ) : (
                <code>{mount.Type === 'tmpfs' ? 'In memory' : mount.Source}</code>
              )}
              {!mount.RW && <span className={styles.faint}> read only</span>}
            </>,
          ])}
        />
      </Section>

      <Section title="Networks">
        <Rows
          rows={Object.entries(NetworkSettings.Networks ?? {}).map(([name, { IPAddress, Aliases }]) => [
            <a key="n" href="#" onClick={(event) => (event.preventDefault(), host.do({ action: 'open', view: 'network', params: { network: name } }))}>
              {name}
            </a>,
            <>
              {IPAddress && <code className={styles.item}>{IPAddress}</code>}
              {(Aliases ?? []).filter((alias) => !details.Id.startsWith(alias) && `/${alias}` !== details.Name).map((alias) => (
                <span key={alias} className={styles.alias}>
                  also as <code>{alias}</code>
                </span>
              ))}
            </>,
          ])}
        />
      </Section>

      <Section title="Limits">
        <Rows
          rows={[
            ['Memory', HostConfig.Memory ? memory(HostConfig.Memory) : 'No limit'],
            ['CPU', HostConfig.NanoCpus ? percent(HostConfig.NanoCpus / 1e9) : 'No limit'],
          ]}
        />
      </Section>

      {labels.length > 0 && (
        <Section title="Labels">
          <OwnFirst own={labels.filter((label) => !given.includes(label)).map(labelRow)} others={given.map(labelRow)} from="Compose and the image" />
        </Section>
      )}

      <Section title="Details">
        <Rows
          rows={[
            ['Container', <Id key="c" id={details.Id} />],
            ['Image', <Id key="i" id={details.Image} />],
            ['Created', time(Date.parse(details.Created))],
          ]}
        />
        <Button look="outlined" className={styles.more} onClick={() => setRaw(true)}>
          Show JSON
        </Button>
      </Section>
    </div>
  );
}

/** Null if it is gone, which is possible while a container still uses it. */
function useImage(id: string): ImageDetails | null | undefined {
  const { docker } = useEngine();
  const [image, setImage] = useState<ImageDetails | null>();
  useEffect(() => {
    const stopped = new AbortController();
    docker.images.inspect(id, { signal: stopped.signal }).then(setImage, () => !stopped.signal.aborted && setImage(null));
    return () => stopped.abort();
  }, [docker, id]);
  return image;
}

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className={styles.section}>
      <div>
        <h2>{title}</h2>
        {note && <p>{note}</p>}
      </div>
      <div>{children}</div>
    </section>
  );
}

function Id({ id }: { id: string }) {
  return (
    <span className={styles.id}>
      <code>{shortId(id)}</code>
      <CopyButton small text={id.replace(/^sha256:/, '')} />
    </span>
  );
}

const words = new Intl.ListFormat('en');
const list = (options: string[]) => words.format(options);

const labelRow = ([name, value]: [string, string]): [ReactNode, ReactNode] => [<code key="l">{name}</code>, value ? <code key="v">{value}</code> : <Nothing key="v" />];

const Nothing = () => <span className={styles.faint}>Empty</span>;

/** What somebody has set comes first. The rest is seldom interesting. */
function OwnFirst({ own, others, from }: { own: [ReactNode, ReactNode][]; others: [ReactNode, ReactNode][]; from: string }) {
  return (
    <>
      <Rows rows={own} />
      {others.length > 0 && (
        <details className={styles.inherited}>
          <summary>
            {others.length} from {from}
          </summary>
          <Rows rows={others} />
        </details>
      )}
    </>
  );
}

const SECRET = /pass|secret|token|credential|private|api_?key|_key$/i;

function Environment({ own, inherited }: { own: string[]; inherited: string[] }) {
  const [shown, setShown] = useState<ReadonlySet<string>>(new Set());
  const pairs = own.map((text) => ({ text, name: text.split('=', 1)[0]!, value: text.slice(text.indexOf('=') + 1) }));
  const [set, fromImage] = [pairs.filter(({ text }) => !inherited.includes(text)), pairs.filter(({ text }) => inherited.includes(text))];
  const row = ({ name, value }: (typeof pairs)[number]): [ReactNode, ReactNode] => {
    const hidden = SECRET.test(name) && value !== '' && !shown.has(name);
    return [
      <code key="n">{name}</code>,
      hidden ? (
        <button type="button" className={styles.secret} data-tip="Show" onClick={() => setShown(new Set([...shown, name]))}>
          ••••••••
        </button>
      ) : value === '' ? (
        <Nothing />
      ) : (
        <code>{value}</code>
      ),
    ];
  };
  return <OwnFirst own={set.map(row)} others={fromImage.map(row)} from="the image" />;
}

const testOf = ([kind, ...words]: string[]) => (kind === 'NONE' ? 'Off' : kind === 'CMD-SHELL' ? words.join(' ') : words.map(quote).join(' '));

const seconds = (nanoseconds: number | undefined, usual: number) => `${(nanoseconds || usual * 1e9) / 1e9} s`;

function restartWords({ Name, MaximumRetryCount }: { Name: string; MaximumRetryCount?: number }): string {
  if (Name === 'always') return 'Always';
  if (Name === 'unless-stopped') return 'Unless stopped';
  return MaximumRetryCount ? `On failure, up to ${plural(MaximumRetryCount, 'time')}` : 'On failure';
}
