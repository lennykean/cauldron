import { useEffect, useId, useRef, useState, type ClipboardEvent, type ComponentProps, type ReactNode } from 'react';
import type { ContainerConfig } from '@cauldron/api-client';
import { useLists, useRuns } from '../../model/engine.ts';
import { fromCommand, hasSecretValue, isCommand, quote, type Pair, type Problems, type RunOptions } from '../../model/run-options.ts';
import { portsInTheWay } from '../../model/run-plan.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { Check, Field, Select } from '../../ui/field.tsx';
import styles from './run.module.css';

interface FormProps {
  options: RunOptions;
  draft: RunOptions;
  onChange(change: Partial<RunOptions>): void;
  problems: Problems;
  /** Somebody wanted to run it, so everything that is wrong shows. */
  strict: boolean;
  /** What the image says, also before it is here. */
  own: Partial<ContainerConfig> | undefined;
  /** The variables that this image has asked for before. */
  asked: readonly string[];
  /** What to say behind one with a password. */
  aboutPassword(name: string): string | undefined;
}

export function RunForm({ options, draft, onChange, problems, strict, own = {}, asked, aboutPassword }: FormProps) {
  const { volumes, networks } = useLists();
  const canBind = useRuns()?.isSupported;
  const volumeNames = useId();
  type TextField = 'name' | 'command' | 'entrypoint' | 'user' | 'workingDir' | 'hostname' | 'memory' | 'cpus' | 'platform';
  const text = (field: TextField, label: string, props: Partial<ComponentProps<typeof Field>>) => (
    <Field mono aria-label={label} value={options[field]} onChange={(value) => onChange({ [field]: value })} problem={problems[field]} {...props} />
  );
  /** What the image says, if it is here, is the best hint. */
  const ofImage = (words: string[] | undefined) => (words?.length ? { placeholder: words.map(quote).join(' ') } : { otherwise: 'Image default' });
  const newVolumes = Object.keys(own.Volumes ?? {}).filter((path) => !options.volumes.some(({ target }) => target === path));
  return (
    <div className={styles.form}>
      <ImagePart image={options.image} onChange={onChange} problem={problems.image} strict={strict} />

      <Part title="Name" problem={problems.name}>
        {text('name', 'Name', { otherwise: 'Image name', ...(options.network && options.network !== 'none' && { tip: `Also the host name in ${options.network}` }) })}
      </Part>

      <PortPart ports={options.ports} problems={problems} own={own} onChange={(ports) => onChange({ ports })} />

      <List<RunOptions['volumes'][number]>
        title={canBind ? 'Mounts' : 'Volumes'}
        add="Add Volume"
        problems={problems}
        field="volumes"
        rows={options.volumes}
        draft={draft.volumes}
        onChange={(volumes) => onChange({ volumes })}
        empty={{ source: '', target: '', readOnly: false }}
        row={(volume, change) => (
          <>
            {volume.home ? (
              <Field mono aria-label="Mount source" placeholder="~/.config" value={volume.source} onChange={(source) => change({ source })} />
            ) : (
              <Field mono aria-label="Volume" otherwise="New volume" list={volumeNames} value={volume.source} onChange={(source) => change({ source })} />
            )}
            <span aria-hidden>→</span>
            <Field mono aria-label="Path in the container" placeholder="/data" value={volume.target} onChange={(target) => change({ target })} />
            <Check checked={volume.readOnly} onChange={(readOnly) => change({ readOnly })}>
              Read only
            </Check>
          </>
        )}
      >
        <datalist id={volumeNames}>
          {volumes.map(({ Name }) => (
            <option key={Name} value={Name} />
          ))}
        </datalist>
        {canBind && (
          <Button icon="plus" onClick={() => onChange({ volumes: [...options.volumes, { source: '', target: '', readOnly: true, home: true }] })}>
            Add Bind Mount
          </Button>
        )}
        {newVolumes.map((path) => (
          <Button key={path} icon="plus" onClick={() => onChange({ volumes: [...options.volumes, { source: volumeName(options), target: path, readOnly: false }] })} tip="Volume of the image">
            {path}
          </Button>
        ))}
      </List>

      <VariablePart isHidden about={(name) => aboutPassword(name) ?? (asked.includes(name) && 'Required')} rows={options.environment} draft={draft.environment} problems={problems} onChange={(environment) => onChange({ environment })} />

      <details className={styles.more} open={hasMore(options, problems)}>
        <summary>More options</summary>
        <Part title="Command" problem={problems.command}>
          {text('command', 'Command', ofImage(own.Cmd))}
        </Part>
        <Part title="Network" problem={problems.network}>
          <Select
            label="Network"
            value={options.network}
            onChange={(network) => onChange({ network })}
            options={[
              { value: '', label: 'bridge' },
              ...networks.filter(({ Name }) => !['bridge', 'host', 'none'].includes(Name)).map(({ Name }) => ({ value: Name, label: Name })),
              { value: 'none', label: 'none' },
              // One that is not there yet, from a command that somebody has pasted.
              ...(options.network && options.network !== 'none' && !networks.some(({ Name }) => Name === options.network) ? [{ value: options.network, label: `${options.network} (missing)` }] : []),
            ]}
          />
        </Part>
        <Part title="Restart policy" problem={problems.restart}>
          <Select
            label="Restart policy"
            value={options.remove ? 'remove' : options.restart.split(':')[0] || 'no'}
            onChange={(choice) => onChange(choice === 'remove' ? { remove: true, restart: '' } : { remove: false, restart: choice === 'no' ? '' : choice })}
            options={[
              { value: 'no', label: 'Never' },
              { value: 'remove', label: 'Remove on exit' },
              { value: 'on-failure', label: 'On failure' },
              { value: 'unless-stopped', label: 'Unless stopped' },
              { value: 'always', label: 'Always' },
            ]}
          />
        </Part>
        <Part title="Terminal">
          <Check checked={options.terminal} onChange={(terminal) => onChange({ terminal, terminalFlag: undefined, detached: undefined, attach: undefined, stdinOnce: undefined })}>
            {options.terminalFlag === 't' ? 'TTY only' : 'Interactive'}
          </Check>
        </Part>
        <Part title="Entrypoint">{text('entrypoint', 'Entrypoint', ofImage(own.Entrypoint))}</Part>
        <Part title="Working directory">{text('workingDir', 'Working directory', { placeholder: own.WorkingDir || '/' })}</Part>
        <Part title="User">{text('user', 'User', { placeholder: own.User || 'root' })}</Part>
        <Part title="Host name">{text('hostname', 'Host name', { otherwise: 'Container ID' })}</Part>
        <Part title="Memory limit" problem={problems.memory}>
          {text('memory', 'Memory limit', { otherwise: 'No limit' })}
        </Part>
        <Part title="CPU limit" problem={problems.cpus}>
          {text('cpus', 'CPU limit', { otherwise: 'No limit' })}
        </Part>
        <Part title="Platform">{text('platform', 'Platform', { otherwise: 'Automatic' })}</Part>
        <Part title="Init">
          <Check checked={options.init} onChange={(init) => onChange({ init })}>
            Forward signals, reap processes
          </Check>
        </Part>
        <Pairs title="Labels" add="Add Label" field="labels" rows={options.labels} problems={problems} onChange={(labels) => onChange({ labels })} />
      </details>
    </div>
  );
}

interface PortProps {
  ports: RunOptions['ports'];
  problems: Problems;
  /** What the image says. */
  own: Partial<ContainerConfig> | undefined;
  /** The one that has these ports already. */
  container?: string;
  onChange(ports: RunOptions['ports']): void;
}

export function PortPart({ ports, problems, own = {}, container, onChange }: PortProps) {
  const newPorts = Object.keys(own.ExposedPorts ?? {}).map((port) => port.replace('/tcp', '')).filter((port) => !ports.some(({ inside }) => inside.replace('/tcp', '') === port));
  return (
    <List
      title="Ports"
      add="Add Port"
      problems={problems}
      field="ports"
      rows={ports}
      onChange={onChange}
      empty={{ outside: '', inside: '' }}
      row={(port, change) => (
        <>
          <Field mono aria-label="Port outside" otherwise="Any free port" value={port.outside} onChange={(outside) => change({ outside })} />
          <span aria-hidden>→</span>
          <Field mono aria-label="Port in the container" placeholder="80" value={port.inside} onChange={(inside) => change({ inside })} />
          <PortNote port={port} container={container} onTake={(outside) => change({ outside })} />
        </>
      )}
    >
      {newPorts.map((port) => (
        <Button key={port} icon="plus" onClick={() => onChange([...ports, { outside: usual(port), inside: port }])} tip="Port of the image">
          {port}
        </Button>
      ))}
    </List>
  );
}

export const VariablePart = (props: Omit<PairsProps, 'title' | 'add' | 'field'>) => <Pairs title="Variables" add="Add Variable" field="environment" {...props} />;

interface ImageProps extends Pick<FormProps, 'onChange' | 'strict'> {
  image: string;
  problem: string | undefined;
}

/** Many people have a whole command at hand, so this field takes one too. */
function ImagePart({ image, onChange, problem, strict }: ImageProps) {
  const names = useId();
  const { images } = useLists();
  /** The command that somebody is writing. The other fields already show what it says. */
  const [draft, setDraft] = useState<string>();
  const shown = draft !== undefined && !strict ? undefined : problem;
  const write = (text: string) => {
    const command = isCommand(text);
    setDraft(command ? text : undefined);
    try {
      onChange(command ? fromCommand(text) : { image: text });
    } catch {
      onChange({ image: text });
    }
  };
  return (
    <Part title="Image" problem={shown}>
      <Field mono aria-label="Image" placeholder="nginx:alpine" autoFocus={!image} list={names} value={draft ?? image} onChange={write} onBlur={() => setDraft(undefined)} problem={shown} />
      <datalist id={names}>
        {images.flatMap(({ RepoTags }) => RepoTags ?? []).map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>
    </Part>
  );
}

/** The way out for a port that somebody else has. What is wrong stands below the line. */
function PortNote({ port, container, onTake }: { port: RunOptions['ports'][number]; container: string | undefined; onTake(outside: string): void }) {
  const { containers } = useLists();
  const [taken] = portsInTheWay([port], containers.filter(({ Id }) => Id !== container));
  if (!taken) return <span />;
  return (
    <span>
      <Button link onClick={() => onTake(taken.instead)}>
        Use {taken.free}
      </Button>
    </span>
  );
}

/** Ports below 1024 often have a well-known neighbor that is free. */
const usual = (port: string) => ({ 80: '8080', 443: '8443' })[Number(port)] ?? port.split('/')[0]!;

const volumeName = ({ name, image }: RunOptions) => `${name || image.split('/').at(-1)!.split(/[:@]/)[0] || 'my'}-data`;

const hasMore = ({ command, network, restart, remove, terminal, entrypoint, workingDir, user, hostname, memory, cpus, platform, init, labels }: RunOptions, problems: Problems) =>
  !!(command || network || restart || remove || terminal || entrypoint || workingDir || user || hostname || memory || cpus || platform || init || labels.length || problems.command || problems.network || problems.restart || problems.memory || problems.cpus) || undefined;

function Part({ title, problem, children }: { title: string; problem?: string; children: ReactNode }) {
  return (
    <section className={styles.part} data-problem={problem}>
      <h2>{title}</h2>
      <div>
        {children}
        {problem && <p className={styles.failed}>{problem}</p>}
      </div>
    </section>
  );
}

interface ListProps<Row> {
  title: string;
  add: string;
  field: string;
  rows: Row[];
  /** Includes suggestions hidden by a matching row while typing. */
  draft?: Row[];
  empty: Row;
  problems: Problems;
  onChange(rows: Row[]): void;
  row(row: Row, change: (change: Partial<Row>) => void, index: number): ReactNode;
  /** More buttons next to the one that adds a row. */
  children?: ReactNode;
}

function List<Row>({ title, add, field, rows, draft = rows, empty, problems, onChange, row, children }: ListProps<Row>) {
  const end = useRef<HTMLDivElement>(null);
  const isNew = useRef(false);
  useEffect(() => {
    if (isNew.current) end.current?.previousElementSibling?.querySelector('input')?.focus();
    isNew.current = false;
  }, [rows.length]);
  return (
    <Part title={title}>
      {rows.map((each, i) => {
        // Keep the input mounted when a suggestion above it disappears or returns.
        const index = draft.length === rows.length ? i : draft.indexOf(each);
        const problem = problems[`${field}.${i}`];
        return (
          <div key={index} className={styles.row} data-problem={problem}>
            {row(each, (change) => onChange(draft.with(index, { ...each, ...change })), i)}
            <IconButton icon="close" label="Remove" onClick={() => onChange(rows.toSpliced(i, 1))} />
            {problem && <p className={styles.failed}>{problem}</p>}
          </div>
        );
      })}
      <div ref={end} className={styles.add}>
        <Button icon="plus" onClick={() => ((isNew.current = true), onChange([...rows, empty]))}>
          {add}
        </Button>
        {children}
      </div>
    </Part>
  );
}

interface PairsProps {
  title: string;
  add: string;
  field: string;
  rows: Pair[];
  draft?: Pair[];
  problems: Problems;
  onChange(rows: Pair[]): void;
  about?(name: string): ReactNode;
  /** Whether passwords are not on the screen before somebody wants to see them. Nobody has typed them here. */
  isHidden?: boolean;
}

function Pairs({ rows, onChange, about, isHidden = false, ...props }: PairsProps) {
  /** Whole `.env` files fit into the first field. */
  const paste = (event: ClipboardEvent, index: number) => {
    const lines = event.clipboardData.getData('text').split('\n').map((line) => line.trim().replace(/^export /, '')).filter((line) => line && !line.startsWith('#'));
    if (!lines.every((line) => /^[\w.-]+=/.test(line))) return;
    event.preventDefault();
    const pairs = lines.map((line) => ({ name: line.slice(0, line.indexOf('=')), value: line.slice(line.indexOf('=') + 1).replace(/^(["'])(.*)\1$/, '$2') }));
    onChange(rows.toSpliced(index, 1, ...pairs));
  };
  return (
    <List<Pair>
      {...props}
      rows={rows}
      onChange={onChange}
      empty={{ name: '', value: '' }}
      row={(pair, change, i) => (
        <>
          <Field mono aria-label={props.title === 'Labels' ? 'Label' : 'Variable'} placeholder="NAME" value={pair.name} onChange={(name) => change({ name })} onPaste={(event) => paste(event, i)} />
          <span>=</span>
          <Value key={pair.name} {...pair} isHidden={isHidden} onChange={(value) => change({ value, ...(pair.nameOnly && { nameOnly: false }), ...(pair.needsValue && { needsValue: false }) })} />
          <span>{about?.(pair.name)}</span>
        </>
      )}
    />
  );
}

function Value({ name, value, nameOnly, needsValue, isHidden, onChange }: Pair & { isHidden: boolean; onChange(value: string): void }) {
  const [isShown, setShown] = useState(false);
  const hides = isHidden && hasSecretValue({ name, value, needsValue });
  const eye = hides && <IconButton small icon={isShown ? 'hide' : 'show'} label={isShown ? 'Hide' : 'Show'} onClick={() => setShown(!isShown)} />;
  return <Field mono type={hides && !isShown ? 'password' : 'text'} aria-label="Value" otherwise={nameOnly ? 'From Cauldron' : needsValue ? 'Required' : 'Empty'} value={value} hint={eye} onChange={onChange} />;
}
