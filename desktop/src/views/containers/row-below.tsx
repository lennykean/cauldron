// What stands below a row: the last line that its container has written, what it asks, or why it has failed.

import type { ContainerDetails, ContainerSummary, Environment, EnvironmentContainer } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { useHost } from '../../host/host.ts';
import { computer } from '../../model/computer.ts';
import { useEngine, useLists, useMachine } from '../../model/engine.ts';
import { memory } from '../../model/format.ts';
import { isUnderWay, statusOfItem, type Item, type Project } from '../../model/items.ts';
import type { LogLine } from '../../model/logs.ts';
import { damagedVolume, failureOf, hasDamagedFiles, takenPort, whyTaken } from '../../model/making.ts';
import type { LinePlace } from '../../model/places.ts';
import { baseName, LAST_LINES, lastOf, pathIn } from '../../model/project-page.ts';
import { isOomEnded } from '../../model/status.ts';
import { useContainer } from '../../model/use-container.ts';
import { useLogs } from '../../model/use-logs.ts';
import { Button } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { REPAIRED } from '../../ui/repaired.tsx';
import { DownloadActions } from '../download-actions.tsx';
import styles from './rows.module.css';
import { StopOther } from './stop-other.tsx';
import type { Help } from './use-help.ts';

const LastLine = ({ text }: { text: string }) => <p className={classes(styles.below, styles.line)}>{text}</p>;

/** For a container that runs while others are still being made. Until it writes something, this says how it was made. */
function LastLineOf({ container, otherwise }: { container: ContainerSummary; otherwise: string }) {
  const { details } = useContainer(container.Id);
  return details ? <Following details={details} otherwise={otherwise} /> : <LastLine text={otherwise} />;
}

function Following({ details, otherwise }: { details: ContainerDetails; otherwise: string }) {
  return <LastLine text={useLastLines(details, 1)[0] ?? otherwise} />;
}

/** The end of what a container has written, without empty lines. */
function useLastLines(details: ContainerDetails, most: number): string[] {
  const { docker } = useEngine();
  // An empty line at the end would leave nothing.
  const { logs } = useLogs(docker, details, useLists().starts.get(details.Id) ?? 0, most * 4);
  const version = useSyncExternalStore(logs.subscribe, () => logs.version);
  return useMemo(() => endOf(logs.lines, most), [logs, version, most]);
}

function endOf(lines: readonly LogLine[], most: number): string[] {
  const found: string[] = [];
  for (let i = lines.length - 1; i >= 0 && found.length < most; i--) {
    const { event, text } = lines[i]!;
    if (!event && text.trim()) found.unshift(text);
  }
  return found;
}

interface BelowProps {
  item: Item;
  project: Project;
  help: Help;
  /** Its last line has a place below the row until all containers run. */
  hasLine?: boolean;
  /** Several containers can need the same file. Only the first one asks for it. */
  asks?: boolean;
  /** Shows everything that it has written, or its page if that is not here. */
  onOutput?(): void;
}

export function Below({ item, project, help, hasLine, asks, onOutput }: BelowProps) {
  const { plan, container } = item;
  const { environment } = project;
  const isBusy = !!environment?.operation && environment.operation.ended === null;
  const question = useQuestion(asks ? plan?.problem : undefined, isUnderWay(project));
  const line = plan?.line ?? '';
  return (
    <>
      {statusOfItem(item) === 'failed' ? (
        <Failure
          container={container}
          plan={plan}
          onAgain={() => (container ? help.startAgain(item) : help.goOn())}
          waits={isBusy ? 'Waiting for others' : undefined}
          onFile={environment ? help.openFile : undefined}
          onOutput={onOutput}
        />
      ) : (
        hasLine && (container ? <LastLineOf container={container} otherwise={line} /> : <LastLine text={line} />)
      )}
      {plan?.kept && <Kept reason={plan.kept} name={plan.name} disabled={isBusy} onAgain={help.apply} />}
      {question && environment?.volume && <FileQuestion {...question} environment={environment} onFile={help.openFile} />}
    </>
  );
}

export type MissingFile = NonNullable<NonNullable<EnvironmentContainer['problem']>['missing']>;

interface Asked {
  missing: MissingFile;
  /** What wci has said first, and what it says now. Undefined when the file is there, and nothing is missing in it. */
  first: string;
  now: string | undefined;
}

/** The line stays when somebody has answered, until everything runs. Otherwise the rows below it would jump under the pointer. */
function useQuestion(problem: EnvironmentContainer['problem'], stays: boolean): Asked | undefined {
  const asked = useRef<Asked>(undefined);
  if (problem?.missing) asked.current = { missing: problem.missing, first: asked.current?.first ?? problem.text, now: problem.text };
  else if (!stays) asked.current = undefined;
  else if (asked.current) asked.current = { ...asked.current, now: undefined };
  return asked.current;
}

/** The project needs a file that nobody has put into the repository. wci goes on by itself as soon as it is there. */
function FileQuestion({ missing: { file, example }, first, now, environment, onFile }: Asked & { environment: Environment; onFile(place: LinePlace): void }) {
  const host = useHost();
  const { cauldron } = useEngine();
  const [answer, setAnswer] = useState<string>();
  /** What the field for the whole file has at the beginning. */
  const [names, setNames] = useState<string>();
  const place = { volume: environment.volume! };
  const read = (name: string) => cauldron.files.read(place, pathIn(environment, name));
  const write = async (from: () => Promise<Uint8Array>, answer: string) => {
    try {
      await cauldron.files.write(place, pathIn(environment, file), await from());
      setAnswer(answer);
    } catch (error) {
      host.do({ action: 'notify', kind: 'error', text: `Cannot write ${file}: ${messageOf(error)}` });
    }
  };
  // A copy of an example can have gaps, and then wci says that they are still there.
  const hasGaps = now !== undefined && now !== first;
  if (hasGaps || now === undefined || answer) {
    return (
      <div className={classes(styles.below, styles.question)}>
        <span role="status">{hasGaps ? now : (answer ?? `${file} is there.`)}</span>
        <Button link onClick={() => onFile({ path: file, line: 1 })}>
          Open {file}
        </Button>
      </div>
    );
  }
  if (names !== undefined) {
    const save = (text: string) => void write(async () => new TextEncoder().encode(text.endsWith('\n') ? text : `${text}\n`), `Saved ${file}.`);
    return <WholeFile file={file} names={names} onSave={save} onCancel={() => setNames(undefined)} />;
  }
  // Whoever has the values does not want to type the names, too.
  const paste = async () => setNames(example ? withoutValues(new TextDecoder().decode(await read(example).catch(() => new Uint8Array()))) : '');
  return (
    // The row says what is missing, and only the tooltip which file asks for it.
    <div className={classes(styles.below, styles.question)} role="group" aria-label={now} data-tip={now}>
      <span className={styles.buttons}>
        {example && (
          <Button look="solid" small onClick={() => void write(() => read(example), `Created ${file} from ${example}.`)}>
            Create from {baseName(example)}
          </Button>
        )}
        <FileButton solid={!example} tip={file.startsWith('.') && computer === 'Mac' ? '⇧⌘. shows hidden files' : undefined} onFile={(chosen) => void write(async () => new Uint8Array(await chosen.arrayBuffer()), `Copied ${file} from this ${computer}.`)}>
          Choose File…
        </FileButton>
        <Button look="outlined" small onClick={() => void paste()}>
          Paste…
        </Button>
      </span>
    </div>
  );
}

interface WholeFileProps {
  file: string;
  names: string;
  onSave(text: string): void;
  onCancel(): void;
}

/** A field for all of a small file. The cursor is where the first value belongs. */
function WholeFile({ file, names, onSave, onCancel }: WholeFileProps) {
  const [text, setText] = useState(names);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const first = names.search(/=$/m);
    field.current?.focus();
    field.current?.setSelectionRange(first + 1, first + 1);
  }, [names]);
  const onKeyDown = ({ key, metaKey, ctrlKey }: KeyboardEvent) => {
    if (key === 'Escape') onCancel();
    else if (key === 'Enter' && (metaKey || ctrlKey) && text !== names) onSave(text);
  };
  return (
    <div className={classes(styles.below, styles.question)} onKeyDown={onKeyDown}>
      <textarea ref={field} aria-label={`Contents of ${file}`} rows={Math.min(14, Math.max(4, text.split('\n').length + 1))} spellCheck={false} autoComplete="off" value={text} onChange={({ target }) => setText(target.value)} />
      <Button look="solid" small disabled={text === names} onClick={() => onSave(text)}>
        Save as {file}
      </Button>
      <Button small onClick={onCancel}>
        Cancel
      </Button>
    </div>
  );
}

/** `PASSWORD=change-me` becomes `PASSWORD=`. Comments stay, because they explain. */
export const withoutValues = (text: string): string => text.replace(/^(\s*(?:export\s+)?[\w.-]+=).*$/gm, '$1');

/** Asks for one file on the PC. */
function FileButton({ children, solid, tip, onFile }: { children: ReactNode; solid: boolean; tip?: string; onFile(file: File): void }) {
  const choose = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.addEventListener('change', () => input.files?.[0] && onFile(input.files[0]));
    input.click();
  };
  return (
    <Button look={solid ? 'solid' : 'outlined'} small tip={tip} onClick={choose}>
      {children}
    </Button>
  );
}

/** It runs, but not as the file says now. */
function Kept({ reason, name, disabled, onAgain }: { reason: string; name: string; disabled: boolean; onAgain(): void }) {
  const { containers } = useLists();
  const taken = takenPort(reason, containers);
  return (
    <Reason
      text={`${taken ? whyTaken(taken) : reason} ${name} runs unchanged.`}
      lines={[]}
      buttons={
        <>
          {taken?.by && <StopOther name={taken.by} port={taken.port} disabled={disabled} onStopped={onAgain} />}
          <Button look={taken?.by ? 'outlined' : 'solid'} small disabled={disabled} onClick={onAgain}>
            Apply Again
          </Button>
        </>
      }
    />
  );
}

interface FailureProps {
  container: ContainerSummary | undefined;
  plan: EnvironmentContainer | undefined;
  /** What the engine has found in its output about the end. Without that, the last lines have to do. */
  output?: string[];
  /** Something else helps better than another start. */
  isSecond?: boolean;
  /** Goes on with the project, where it has stopped. */
  onAgain(): void;
  /** Why it is not possible now. */
  waits?: string;
  onFile?(place: LinePlace): void;
  /** Shows everything that it has written. */
  onOutput?(): void;
}

/** The reason in words, the last lines, the place in the file, and what helps. */
export function Failure({ container, plan, output, isSecond = false, onAgain, waits, onFile, onOutput }: FailureProps) {
  const { details } = useContainer(container?.Id ?? '');
  const problem = plan?.state === 'failed' ? plan.problem : undefined;
  const { containers } = useLists();
  const taken = problem && takenPort(problem.text, containers);
  const reason = problem && failureOf(plan!, containers).reason;
  const range = problem?.range;
  const lines = lastOf(problem?.output ?? output ?? []);
  // Without any output, it is a mistake in the file, and nothing gets better without changing that.
  const isInFile = !!range && !!onFile && lines.length === 0;
  const isNew = !!plan && !container;
  const owner = taken?.by;
  const damaged = problem && damagedVolume(problem.text);
  const isDamaged = !!damaged || (!!problem && !!container && hasDamagedFiles(problem.text));
  const again = (
    <DownloadActions key="again" text={problem?.text ?? details?.State.Error}>
      <Button look={isInFile || owner || isDamaged || isSecond ? 'outlined' : 'solid'} small disabled={!!waits} tip={waits} onClick={onAgain}>
        {isNew ? 'Try Again' : 'Start Again'}
      </Button>
    </DownloadActions>
  );
  const open = range && onFile && (
    <Button key="open" look={isInFile ? 'solid' : 'outlined'} small onClick={() => onFile({ path: range.file, line: range.line, column: range.column })}>
      Open {baseName(range.file)}, Line {range.line}
    </Button>
  );
  const buttons = (
    <>
      {taken?.by && <StopOther name={taken.by} port={taken.port} disabled={!!waits} onStopped={onAgain} />}
      {isDamaged && <Repair volume={damaged} container={container} disabled={!!waits} onRepaired={onAgain} />}
      {isInFile ? [open, again] : [again, open]}
      {onOutput && (container || plan?.dockerfile) && (
        <Button look="outlined" small onClick={onOutput}>
          {isNew ? 'All Output' : 'Logs'}
        </Button>
      )}
    </>
  );
  // It has never run this time, so all of its lines are older, and say nothing about this.
  if (!problem && details?.State.Error) return <Reason text={details.State.Error} lines={[]} buttons={buttons} />;
  if (lines.length > 0 || !details) return <Reason text={reason} lines={lines} buttons={buttons} />;
  return <Ended details={details} text={reason} buttons={buttons} />;
}

/** Repairs a damaged volume, or else the container's own files, with what can still be read. */
function Repair({ volume, container, disabled, onRepaired }: { volume: string | undefined; container: ContainerSummary | undefined; disabled: boolean; onRepaired(): void }) {
  const host = useHost();
  const { docker, cauldron } = useEngine();
  const [isWorking, setWorking] = useState(false);
  const [problem, setProblem] = useState<string>();
  const name = volume ?? container?.Names?.[0]?.slice(1) ?? 'the container';
  const repair = async () => {
    if (!volume) return cauldron.repair(container!.Id);
    const { Labels } = await docker.volumes.create({ Name: volume, DriverOpts: { rescue: volume } });
    return Labels?.[REPAIRED];
  };
  const start = async () => {
    setWorking(true);
    setProblem(undefined);
    try {
      host.do({ action: 'notify', kind: 'info', text: `${name} is repaired. ${(await repair()) ?? ''}` });
      onRepaired();
    } catch (error) {
      // It stays here, because a notification is gone after some seconds.
      setProblem(`Cannot repair ${name}: ${messageOf(error)}`);
    } finally {
      setWorking(false);
    }
  };
  return (
    <>
      {problem && (
        <p className={styles.problem} role="alert">
          {problem}
        </p>
      )}
      <Button look="solid" small disabled={disabled || isWorking} onClick={() => void start()}>
        {isWorking ? 'Repairing…' : 'Repair and Start'}
      </Button>
    </>
  );
}

/** It was running, so its own logs say why it has ended. */
function Ended({ details, text, buttons }: { details: ContainerDetails; text: string | undefined; buttons: ReactNode }) {
  const lines = useLastLines(details, LAST_LINES);
  const oom = isOomEnded(details.State);
  return <Reason text={oom ? <OutOfMemory name={details.Name.slice(1)} limit={details.State.MemoryLimit ? details.HostConfig?.Memory : undefined} /> : text} lines={oom ? [] : lines} buttons={buttons} />;
}

const Reason = ({ text, lines, buttons }: { text: ReactNode; lines: string[]; buttons: ReactNode }) => (
  <div className={classes(styles.below, styles.reason)}>
    {text && <p>{text}</p>}
    {lines.length > 0 && (
      <pre>
        {lines.map((line, i) => (
          <span key={i}>{`${line}\n`}</span>
        ))}
      </pre>
    )}
    <div className={styles.buttons}>{buttons}</div>
  </div>
);

/** It is not always the one that needs the most. */
function OutOfMemory({ name, limit }: { name: string; limit?: number }) {
  const { containers } = useLists();
  const most = useMachine((picture) => picture && [...picture.containers].reduce<string>((most, [id, { memory }]) => (memory > (picture.containers.get(most)?.memory ?? 0) ? id : most), ''));
  const used = useMachine((picture) => (most ? picture?.containers.get(most)?.memory : undefined));
  const biggest = containers.find(({ Id }) => Id === most)?.Names?.[0]?.slice(1);
  if (limit && limit > 0) return `Limit: ${memory(limit)}.`;
  return biggest && used && biggest !== name ? `Out of memory (${biggest} uses ${memory(used)}).` : 'Out of memory.';
}
