// What a Compose file starts, before it does: each container, where it opens, what it still needs, and what it gets of
// Cauldron's own files. A stranger can have written it, so nothing runs before somebody has seen this. Enter runs it.

import type { LookAbsent, LookContainer } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { Fragment, useEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useHost } from '../../host/host.ts';
import { computer } from '../../model/computer.ts';
import { useEngine } from '../../model/engine.ts';
import { askForFile, askForFolder } from '../../model/folder/choose.ts';
import { contentsOf, droppedFolder, type Item, type PcFolder } from '../../model/folder/folder.ts';
import { bytes, plural } from '../../model/format.ts';
import { listed } from '../../model/items.ts';
import { isPassword, madeUp } from '../../model/password.ts';
import type { Around } from '../../model/run-plan.ts';
import { below, calledPath, COMPOSE, envWith, isOneFile, mentionsOf, movedPorts, nameOfStack, overrideFor, overrideText, placeOfFile, textItem, waitingOf, withItems, type Mention, type Moved, type Stack } from '../../model/stack.ts';
import { useSizes } from '../../model/use-sizes.ts';
import { useLeft } from '../../model/use-left.ts';
import { useStackLook } from '../../model/use-stack.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { Field } from '../../ui/field.tsx';
import { Icon } from '../../ui/icon.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { StatusMark } from '../../ui/status.tsx';
import { EarlierData } from './earlier-data.tsx';
import run from './run.module.css';
import styles from './stack.module.css';

export interface StackOrder {
  name: string;
  /** Files that Cauldron does not have yet. */
  items: Item[];
  /** Only these, because the others wait for something. */
  containers?: string[];
  /** Volumes that an earlier one has left, for this one. */
  take?: string[];
  /** By this, Cauldron knows the same files again. */
  mark?: string;
  /** Passwords that nobody has chosen. They are kept with the data. */
  madeUp?: Record<string, string>;
}

interface StackPageProps {
  stack: Stack;
  onChange(stack: Stack): void;
  /** Puts files into a project that Cauldron has already. */
  onFiles(items: Item[]): Promise<void>;
  around: Around;
  onRun(order: StackOrder): void;
  onLeave(): void;
}

export function StackPage({ stack, onChange, onFiles, around, onRun, onLeave }: StackPageProps) {
  const host = useHost();
  const [turn, setTurn] = useState(0);
  const { look, texts, error } = useStackLook(stack, turn);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [choice, setChoice] = useState<{ of: string; uses: boolean }>();
  const [showsFile, setShowsFile] = useState(false);
  const start = useRef<HTMLButtonElement>(null);
  const isEmpty = !!stack.isPasted && stack.items.length === 0;
  const containers = useMemo(() => (isEmpty ? [] : (look?.containers ?? [])), [isEmpty, look]);
  const absent = isEmpty ? [] : (look?.absent ?? []);
  const isTakenName = (name: string) => name !== stack.project && (around.volumes.includes(name) || around.containers.some(({ Names, Labels }) => !!Names?.includes(`/${name}`) || Labels?.['com.docker.compose.project'] === name));
  const wanted = nameOfStack(stack, look, isTakenName);
  const { left, mark, passwords } = useLeft(stack, wanted);
  // Enter only takes it if both are from the same place, and nobody has said another name.
  const uses = !!left && (choice?.of === left.project ? choice.uses : left.isSame && (stack.name ?? left.project) === left.project);
  const empty = left && wanted === left.project ? left.free : wanted;
  const name = uses ? left.project : empty;
  const values = useValues(absent, typed, uses ? passwords : undefined);
  const lacksPassword = uses && absent.some(({ kind, name }) => kind === 'variable' && isPassword(name) && !values[name]);
  const waits = look ? waitingOf(look, values) : new Map<string, string>();
  const now = containers.filter(({ starts }) => starts === 'always');
  const ready = now.filter(({ name }) => !waits.has(name));
  const moved = useMemo(() => movedPorts(containers, around), [containers, around]);
  const override = look && overrideFor(look, texts);
  const nameProblem = isTakenName(name) ? 'Name already in use' : /^[a-z0-9][a-z0-9_-]*$/.test(name) ? undefined : 'Only a-z, 0-9, - and _';
  const mistake = isEmpty ? undefined : (error ?? look?.mistake ?? undefined);
  const canRun = ready.length > 0 && !mistake && !nameProblem;
  const sizes = useSizes(useMemo(() => containers.flatMap(({ image, build }) => (image && !build ? image : [])), [containers]));

  useEffect(() => host.title(name && !isEmpty ? `Run ${name}` : 'Run Compose File'), [host, name, isEmpty]);
  // Enter runs it, unless somebody has begun to do something else here.
  const isTaken = () => document.activeElement?.matches('input, textarea, button:not(:disabled)') ?? false;
  useEffect(() => {
    if (canRun && !lacksPassword && !isTaken()) start.current?.focus({ preventScroll: true });
  }, [canRun, lacksPassword]);

  const give = async (items: Item[], more: Partial<Stack> = {}) => {
    try {
      if (stack.project === undefined) return onChange({ ...stack, ...more, items: withItems(stack.items, items) });
      await onFiles(items);
      setTurn((turn) => turn + 1);
    } catch (error) {
      host.do({ action: 'notify', kind: 'error', text: `Cannot copy this: ${messageOf(error)}` });
    }
  };
  /** The file that somebody looks at stays, also if the folder has another one with its name. */
  const giveFolder = async (folder: PcFolder | undefined, at = '') => {
    if (!folder) return;
    const { name: folderName, items } = await contentsOf(folder);
    if (at && at !== '.') return give(below(at, items));
    const there = new Set(stack.items.map(({ path }) => path));
    await give(items.filter(({ path }) => !there.has(path)), stack.name === undefined && !look?.name ? { name: nameFromFolder(folderName) } : {});
  };
  const write = (text: string) => onChange({ ...stack, items: text ? withItems(stack.items, [textItem(COMPOSE, text)]) : [] });

  /** Somebody has pressed Enter before anybody knew whether there is earlier data. */
  const [isEager, setEager] = useState(false);
  useEffect(() => {
    if (!isEager || left === undefined) return;
    setEager(false);
    // If there is some, the person has not seen it yet.
    if (left === null) begin();
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (left === undefined) setEager(canRun);
    else begin();
  };
  const begin = () => {
    if (!canRun || !look) return;
    const used = Object.fromEntries(absent.flatMap(({ kind, name }) => (kind === 'variable' && values[name] ? [[name, values[name]]] : [])));
    const files = [
      ...(Object.keys(used).length > 0 ? [textItem('.env', envWith(texts['.env'] ?? '', used))] : []),
      ...(moved.length > 0 && override ? [textItem(override, overrideText(look, moved))] : []),
    ];
    const madeUp = Object.fromEntries(Object.entries(used).filter(([name]) => !uses && typed[name] === undefined));
    onRun({ name, mark, ...(Object.keys(madeUp).length > 0 && { madeUp }), items: withItems(stack.items, files), ...(uses && left && { take: left.volumes.map(({ name }) => name) }), ...(ready.length < now.length && { containers: ready.map(({ name }) => name) }) });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') onLeave();
    else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) submit(event);
    else return;
    event.preventDefault();
  };
  const onDrop = async (event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const folder = droppedFolder(event.dataTransfer.items);
    if (folder) return giveFolder(folder);
    const [file] = event.dataTransfer.files;
    if (!file) return;
    const wanted = absent.find(({ kind, name }) => (kind === 'file' || kind === 'variables') && name.split('/').at(-1) === file.name);
    if (wanted) return give([{ path: wanted.name, file }]);
    const text = await file.text();
    const place = placeOfFile(file.name, text);
    if (place && stack.project === undefined) {
      // Another file takes the place of the one before, but not that of a folder.
      const items = isOneFile(stack.given) ? stack.items.filter(({ path }) => !isOneFile(path)) : stack.items;
      return onChange({ ...stack, isPasted: false, items: withItems(items, [textItem(place, text)]), from: `${file.name} from this ${computer}` });
    }
    host.do({ action: 'notify', kind: 'info', text: `${file.name} is not one of the files that are missing.` });
  };

  const text = stack.items.find(({ path }) => path === COMPOSE);
  const isAll = ready.length === 0 || ready.length === now.length;
  const runWords = isAll ? 'Run' : `Run ${ready.length} of ${now.length}`;
  return (
    <form className={run.page} onSubmit={submit} onKeyDown={onKeyDown} onDrop={(event) => void onDrop(event)} onDragEnter={(event) => event.preventDefault()} onDragOver={(event) => event.preventDefault()} aria-label="A Compose file">
      <header>
        <IconButton icon="back" label="Back" onClick={onLeave} />
        <div className={run.title}>
          <h1>{containers.length > 0 ? `Run ${name}` : stack.isPasted ? 'Paste Compose file' : 'Run Compose file'}</h1>
          <p>
            {containers.length > 0 ? `${plural(containers.length, 'container')} · ` : stack.isPasted && isEmpty && 'Or drop a file'}
            {!isEmpty &&
              (look && texts[look.file] != null && !stack.isPasted ? (
                <Button link aria-expanded={showsFile} onClick={() => setShowsFile(!showsFile)}>
                  {stack.from}
                </Button>
              ) : (
                stack.from
              ))}
          </p>
        </div>
        <Button ref={start} type="submit" look="solid" icon="start" disabled={!canRun}>
          {runWords}
        </Button>
      </header>

      {stack.isPasted && <Text file={text?.file} onChange={write} isLarge={containers.length === 0} />}
      {showsFile && !stack.isPasted && look && <pre className={styles.file}>{texts[look.file]}</pre>}
      {mistake && (
        <p className={run.failed} role="alert">
          {mistake}
          {look?.range && ` Line ${look.range.line}.`}
        </p>
      )}
      {!look && !mistake && !isEmpty && <Waiting label="Reading" />}

      {absent.length > 0 && !mistake && (
        <section className={styles.needs} aria-label="What is missing">
          <div className={styles.head}>
            <strong>{absent.some(({ kind }) => kind !== 'variable') ? 'Missing files' : 'Missing values'}</strong>
            {absent.some(({ kind }) => kind !== 'variable') && stack.project === undefined && (
              <Button look="outlined" small icon="files" tip={`The folder of ${stack.given}`} onClick={() => void askForFolder().then((folder) => giveFolder(folder))}>
                Choose Project Folder…
              </Button>
            )}
          </div>
          {absent.map((thing) => (
            <Need
              key={`${thing.kind} ${thing.name}`}
              thing={thing}
              hasRepository={stack.project !== undefined}
              value={values[thing.name] ?? ''}
              isMadeUp={typed[thing.name] === undefined}
              isOfEarlierData={uses && isPassword(thing.name)}
              example={thing.example ? (texts[thing.example] ?? undefined) : undefined}
              onValue={(value) => setTyped((all) => ({ ...all, [thing.name]: value }))}
              onText={(text) => void give([textItem(thing.name, text)])}
              onFile={() => void askForFile().then((file) => file && give([{ path: thing.name, file }]))}
              onFolder={() => void askForFolder().then((folder) => giveFolder(folder, thing.name))}
            />
          ))}
        </section>
      )}

      {containers.length > 0 && !mistake && (
        <>
          <Table containers={containers} name={name} waits={waits} moved={override ? moved : []} sizes={sizes} />
          {left && (
            <Row title="Earlier data">
              <EarlierData left={left} uses={uses} empty={empty} onChoose={(uses) => setChoice({ of: left.project, uses })} />
            </Row>
          )}
          <Row title="Name">
            <Field className={styles.name} mono aria-label="Name" problem={nameProblem} value={stack.name ?? name} onChange={(name) => onChange({ ...stack, name })} onBlur={() => stack.name === '' && onChange({ ...stack, name: undefined })} />
            <span className={styles.soft}>{nameProblem ?? (stack.name && stack.name !== name && `Runs as “${name}”, for the earlier data`)}</span>
          </Row>
          {moved.map((port) => (
            <TakenPort key={`${port.container} ${port.was}`} port={port} file={look!.file} canMove={!!override} mentions={mentionsOf(texts, port.was)} around={around} />
          ))}
          <Row title="Access">
            <span className={styles.soft}>
              <Outside containers={containers} needs={look!.needs.map(({ name }) => name)} />
            </span>
          </Row>
        </>
      )}
    </form>
  );
}

const nameFromFolder = (name: string): string => name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+|-+$/g, '');

/** Passwords are made up once, and stay the same while somebody changes something else. Data that is there has its own, and `kept` are those of them that Cauldron has made up. */
function useValues(absent: readonly LookAbsent[], typed: Readonly<Record<string, string>>, kept: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const suggested = useRef<Record<string, string>>({});
  const values: Record<string, string> = {};
  for (const { kind, name } of absent) if (kind === 'variable') values[name] = typed[name] ?? (kept ? (kept[name] ?? '') : isPassword(name) ? (suggested.current[name] ??= madeUp()) : '');
  return values;
}

function Text({ file, onChange, isLarge }: { file: File | undefined; onChange(text: string): void; isLarge: boolean }) {
  const [text, setText] = useState('');
  const [isRead, setRead] = useState(!file);
  // Only what is there at the beginning. After that, this is the only one who changes it.
  useEffect(() => {
    void file?.text().then((text) => (setText(text), setRead(true)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <textarea
      className={styles.text}
      aria-label="Compose file"
      placeholder={'services:\n  web:\n    image: nginx'}
      rows={isLarge ? 16 : 9}
      spellCheck={false}
      readOnly={!isRead}
      autoFocus={!file}
      value={text}
      onChange={({ currentTarget: { value } }) => (setText(value), onChange(value))}
    />
  );
}

const Row = ({ title, children }: { title: ReactNode; children: ReactNode }) => (
  <div className={run.part}>
    <h2>{title}</h2>
    <div className={styles.answer}>{children}</div>
  </div>
);

interface NeedProps {
  thing: LookAbsent;
  hasRepository: boolean;
  value: string;
  isMadeUp: boolean;
  /** A database keeps the password that it was made with. */
  isOfEarlierData: boolean;
  /** The text of the file that shows what has to be in it. */
  example: string | undefined;
  onValue(value: string): void;
  onText(text: string): void;
  onFile(): void;
  onFolder(): void;
}

/** One thing that is not there, why somebody needs it, and the ways to give it. */
function Need({ thing: { kind, name, example: exampleName, isRequired, containers }, hasRepository, value, isMadeUp, isOfEarlierData, example, onValue, onText, onFile, onFolder }: NeedProps) {
  const [pasted, setPasted] = useState<string>();
  const users = listed(containers);
  const by = users ? `used by ${users}` : 'used by the file';
  const why = {
    folder: isRequired ? `build folder of ${users}` : `${by}, else empty`,
    file: by,
    variables: hasRepository ? `${by}, not in the repository` : by,
    variable: isRequired ? by : `${by}, optional`,
  }[kind];
  return (
    <div className={styles.need}>
      <span>{isRequired && !(kind === 'variable' && value) ? <StatusMark status="asks" size={14} /> : <Icon name={kind === 'variable' ? 'key' : kind === 'folder' ? 'folder' : 'file'} />}</span>
      <strong className={styles.mono} data-cut>
        {calledPath(name)}
      </strong>
      <span className={styles.soft}>
        {why}
        {kind === 'variable' && value && isMadeUp && (isOfEarlierData ? ', password of the earlier data' : ', generated')}
        {kind === 'variable' && !value && isOfEarlierData && '. The earlier data needs its old password'}
      </span>
      <span className={styles.give}>
        {kind === 'variable' && <Field mono aria-label={name} value={value} onChange={onValue} />}
        {kind === 'folder' && name !== '.' && (
          <Button look="outlined" small onClick={onFolder}>
            Choose Folder…
          </Button>
        )}
        {kind === 'variables' && example !== undefined && (
          <Button look="outlined" small onClick={() => onText(example)}>
            Create from {exampleName}
          </Button>
        )}
        {(kind === 'file' || kind === 'variables') && (
          <Button look="outlined" small onClick={onFile}>
            Choose File…
          </Button>
        )}
        {kind === 'variables' && pasted === undefined && (
          <Button look="outlined" small onClick={() => setPasted('')}>
            Paste…
          </Button>
        )}
      </span>
      {pasted !== undefined && (
        <div className={styles.paste}>
          <textarea className={styles.text} aria-label={`Text of ${name}`} placeholder="NAME=value" rows={4} spellCheck={false} autoFocus value={pasted} onChange={({ currentTarget }) => setPasted(currentTarget.value)} />
          <Button look="outlined" small disabled={!pasted.trim()} onClick={() => onText(pasted)}>
            Use
          </Button>
        </div>
      )}
    </div>
  );
}

interface TableProps {
  containers: readonly LookContainer[];
  name: string;
  waits: ReadonlyMap<string, string>;
  moved: readonly Moved[];
  sizes: ReadonlyMap<string, { isHere: boolean; download: number }>;
}

function Table({ containers, name, waits, moved, sizes }: TableProps) {
  const about = ({ name: container, starts, volumes }: LookContainer) => {
    if (waits.has(container)) return `needs ${waits.get(container)}`;
    if (starts !== 'always') return starts === 'onDemand' ? 'on demand' : 'manual start';
    return volumes.length > 0 ? `data in ${listed(volumes.map((volume) => `${name}_${volume}`))}` : '';
  };
  const load = ({ image, build }: LookContainer) => {
    if (build) return 'build';
    const size = image ? sizes.get(image) : undefined;
    return size ? (size.isHere ? 'pulled' : bytes(size.download)) : '';
  };
  return (
    <div role="table" aria-label="Containers" className={styles.table}>
      <div role="row" className={styles.titles}>
        <span role="columnheader" />
        <span role="columnheader">Name</span>
        <span role="columnheader" />
        <span role="columnheader">Port</span>
        <span role="columnheader" />
        <span role="columnheader" className={styles.right}>
          Download
        </span>
      </div>
      {containers.map((container) => (
        <div role="row" key={container.name}>
          <span role="cell">
            <StatusMark status={waits.has(container.name) ? 'asks' : container.starts === 'always' ? 'exited' : 'waiting'} isSaid />
          </span>
          <strong role="cell" data-cut>
            {container.name}
          </strong>
          <span role="cell" data-cut data-tip={container.image ?? undefined}>
            {container.build ? `built from ${calledPath(container.build)}` : container.image}
          </span>
          <span role="cell" data-cut>
            <Ports container={container} moved={moved} />
          </span>
          <span role="cell" data-cut>
            {about(container)}
          </span>
          <span role="cell" className={styles.right}>
            {load(container)}
          </span>
        </div>
      ))}
    </div>
  );
}

/** `8081 instead of 80`, or the numbers that the file has. */
const Ports = ({ container: { name, ports }, moved }: { container: LookContainer; moved: readonly Moved[] }) =>
  ports.map(({ inside, outside, protocol }, i) => {
    const other = moved.find(({ container, was }) => container === name && was === outside);
    return (
      <Fragment key={i}>
        {i > 0 && ', '}
        <span className={styles.port}>{other?.now ?? outside ?? `any → ${inside}`}</span>
        {protocol === 'udp' && ' UDP'}
        {other && ` instead of ${other.was}`}
      </Fragment>
    );
  });

interface TakenPortProps {
  port: Moved;
  file: string;
  canMove: boolean;
  mentions: Mention[];
  around: Around;
}

function TakenPort({ port: { container, was, owner }, file, canMove, mentions, around }: TakenPortProps) {
  const host = useHost();
  const { docker } = useEngine();
  const [isStopping, setStopping] = useState(false);
  const other = around.containers.find(({ Names, State }) => State === 'running' && !!Names?.includes(`/${owner}`));
  const stop = () => {
    setStopping(true);
    docker.containers
      .stop(other!.Id)
      .catch((error) => host.do({ action: 'notify', kind: 'error', text: `Cannot stop ${owner}: ${messageOf(error)}` }))
      .finally(() => setStopping(false));
  };
  return (
    <Row title={`Port ${was}`}>
      <span className={styles.soft}>
        Used by {owner}{!canMove && `, so ${container} can’t start`}
        {canMove && mentions.length > 0 && (
          <>
            .{' '}
            {mentions.map((mention, i) => (
              <Fragment key={i}>
                {i > 0 && (i === mentions.length - 1 ? ' and ' : ', ')}
                <span className={styles.said}>{mention.name}</span> in line {mention.line}
                {mention.file !== file && ` of ${mention.file}`}
              </Fragment>
            ))}{' '}
            still {mentions.length > 1 ? 'say' : 'says'} {was}
          </>
        )}
      </span>
      {other && (
        <Button look="outlined" small disabled={isStopping} onClick={stop}>
          Stop {owner}
        </Button>
      )}
    </Row>
  );
}

const SOCKET = '/var/run/docker.sock';

/** What the containers ask for that is not theirs, and what of it somebody will be asked about. */
function Outside({ containers, needs }: { containers: readonly LookContainer[]; needs: readonly string[] }) {
  const asked = containers.flatMap(({ name, outside }) => (outside.length > 0 ? { name, outside } : []));
  const later = needs.length > 0 && `asks for ${listed(needs)} on start`;
  const hasSocket = asked.some(({ outside }) => outside.includes(SOCKET));
  if (asked.length === 0) return <>{later || 'None'}</>;
  return (
    <>
      {asked.map(({ name, outside }, i) => (
        <Fragment key={name}>
          {i > 0 && ', '}
          {name}: <span className={styles.said}>{listed(outside)}</span>
        </Fragment>
      ))}
      {hasSocket && '. It can create and remove containers and volumes, and open ports in this project'}
      {later && `. It ${later}`}
    </>
  );
}
