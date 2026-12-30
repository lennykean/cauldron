import { useEffect, useMemo, useRef, useState } from 'react';
import type { ContainerSummary, DockerClient, ImageDetails, ImageLook } from '@cauldron/api-client';
import { messageOf, nameOf } from '@cauldron/shared';
import { useHost } from '../../host/host.ts';
import { useEngine, useLists, useRuns } from '../../model/engine.ts';
import { bytes } from '../../model/format.ts';
import { descriptionOf } from '../../model/known-images.ts';
import { defaultsError, preferEdits, readRunDefaults, runRows, withRunDefaults } from '../../model/run-defaults.ts';
import { submitRun, type StartPlan } from '../../model/run-launch.ts';
import { planOf } from '../../model/run-plan.ts';
import { backupName, ReplacementError, sourceOfDuplicate, type DuplicateSource } from '../../model/run-replace.ts';
import { useDetails } from '../../model/use-details.ts';
import { useLook } from '../../model/use-look.ts';
import { useMadeUp } from '../../model/use-made-up.ts';
import { useAround, useStart } from '../../model/use-start.ts';
import { formOptions, fromContainer, hasSecretValue, isCommand, isReady, problemsIn, runDraft, type Problems, type RunOptions } from '../../model/run-options.ts';
import { usePull } from '../../model/use-pull.ts';
import { Button } from '../../ui/button.tsx';
import { Check } from '../../ui/field.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { WaitingForEngine } from '../no-engine.tsx';
import { PullStrata } from '../pull/pull-strata.tsx';
import type { HomeDefaults } from '../settings/home-defaults.ts';
import { CommandField, type CommandDraft } from './command-field.tsx';
import { RunForm } from './run-form.tsx';
import { RunSearch } from './run-search.tsx';
import { DownloadActions } from '../download-actions.tsx';
import styles from './run.module.css';

interface RunViewProps {
  image?: string;
  start?: boolean;
  container?: string;
  /** Without an image: what to look for. */
  search?: string;
  state: unknown;
}

/** With `start`, it runs at once, and this is only there as long as it takes to ask what the image needs. */
export function RunView(props: RunViewProps) {
  const { image, start, container, state } = props;
  const host = useHost();
  const isKnown = useLists().known.has('container');
  const runs = useRuns();
  const startImage = useStart();
  const [problem, setProblem] = useState<string>();
  const [isStarting, setStarting] = useState(false);
  /** Its row in the list says everything else. */
  const run: Run = async (image, plan) => {
    setStarting(true);
    setProblem(undefined);
    try {
      const name = await startImage(image, { plan });
      if (name !== undefined) host.do({ action: 'open', view: 'containers', params: {} });
      host.do({ action: 'close' });
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setStarting(false);
    }
  };
  // There is a state after a reload of the page. It has already run then.
  const hasBegun = useRef(state !== undefined);
  const runsNow = !!start && !!image && !!runs?.isSupported && (!isCommand(image) || isReady(image));
  useEffect(() => {
    if (!runsNow || !isKnown || hasBegun.current) return;
    hasBegun.current = true;
    host.remember({});
    void run(image);
  });
  if (!runs || !isKnown) return <WaitingForEngine />;
  if (runsNow && !problem && (isStarting || !hasBegun.current)) return <Waiting label={`Checking ${isCommand(image) ? 'the image' : image}`} />;
  if (!image && !container && runs.isSupported) return <RunSearch key={props.search} search={props.search} onRun={(image) => void run(image)} isStarting={isStarting} problem={problem} />;
  return <RunPage {...props} start={start && !runs.isSupported} onRun={runs.isSupported ? run : undefined} isStarting={isStarting} problem={problem} />;
}

/** Without a plan, it is what the image says. */
type Run = (image: string, plan?: StartPlan) => Promise<void>;

interface RunPageProps extends RunViewProps {
  /** A real Docker has no runs, and then this page does everything itself. */
  onRun: Run | undefined;
  isStarting: boolean;
  problem: string | undefined;
}

const noDefaults: HomeDefaults = { variables: [], bindings: [] };

function RunPage(props: RunPageProps) {
  const { cauldron } = useEngine();
  const { image, container, onRun, state } = props;
  const restored = isOptions(state) && state.environment != null && state.volumes != null;
  const needed = !!onRun && !container && !restored && !(image && isCommand(image));
  const [defaults, setDefaults] = useState<HomeDefaults | null>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!needed) return;
    const controller = new AbortController();
    const { signal } = controller;
    void readRunDefaults(cauldron, signal).then(
      (rows) => { if (!signal.aborted) setDefaults(rows); },
      () => { if (!signal.aborted) setDefaults(null); },
    );
    return () => controller.abort();
  }, [cauldron, needed, attempt]);

  // No empty draft can be remembered or submitted while the defaults are in flight.
  if (needed && defaults === undefined) return <Waiting label="Loading defaults" />;
  if (needed && defaults === null) return (
    <div className={styles.page}>
      <p className={styles.failed} role="alert">{defaultsError}</p>
      <Button onClick={() => { setDefaults(undefined); setAttempt((n) => n + 1); }}>Retry</Button>
    </div>
  );
  return <RunEditor {...props} defaults={defaults ?? noDefaults} />;
}

function RunEditor({ image, start: startsNow, container, state, onRun, isStarting, problem: runProblem, defaults }: RunPageProps & { defaults: HomeDefaults }) {
  const host = useHost();
  const { docker, cauldron } = useEngine();
  const { known, containers, images } = useLists();
  const [source] = useState(() => sourceOfDuplicate(containers, container, isOptions(state) ? state : undefined));
  const [draft, setDraft] = useState<RunOptions>(() => {
    const saved = isOptions(state) ? state : undefined;
    const initial = formOptions(image, saved);
    return { ...initial, ...runRows(initial, defaults, saved) };
  });
  const options = useMemo(() => preferEdits(draft, defaults), [draft, defaults]);
  const edited = useRef({ environment: false, volumes: false, wholeCommand: false });
  const edit = (change: Partial<RunOptions>) => {
    if (isOptions(change) && change.image !== undefined) edited.current.wholeCommand = true;
    if (change.environment) edited.current.environment = true;
    if (change.volumes) edited.current.volumes = true;
    const next = preferEdits(change, defaults);
    // A new command replaces all old flags, including optional ones like --pull.
    setDraft((now) => isOptions(next) && next.image !== undefined ? { ...next, commandOrigin: true } : { ...now, ...next });
  };
  const [command, setCommand] = useState<CommandDraft>();
  const showCommand = !options.environment.some((row) => row.needsValue || (container && hasSecretValue(row)));
  // A parse error leaves the last valid options in the fields, including their mounts.
  const invalidCommand = showCommand && !!command?.problem;
  useEffect(() => {
    if (!showCommand) setCommand(undefined);
  }, [showCommand]);
  const [replacement, setReplacement] = useState<DuplicateSource>();
  const [mustChoose, setMustChoose] = useState(false);
  const submitting = useRef<AbortController>(undefined);
  useEffect(() => () => submitting.current?.abort(), []);
  const [doing, setDoing] = useState(false);
  const [error, setError] = useState<string>();
  /** How often somebody wanted to run it. Nobody wants to read what is missing before that. */
  const [attempts, setAttempts] = useState(0);
  const strict = attempts > 0;
  const form = useRef<HTMLFormElement>(null);
  const { pull, start: startPull, cancel, forget } = usePull();

  const copy = useCopyOf(docker, source, !!container && !isOptions(state), setDraft);
  useEffect(() => {
    if (copy === 'ready' && !isCommand(options.image)) host.remember({ ...runDraft(options), ...(source && { duplicateOf: source }) });
  }, [host, options, copy, source]);
  const verb = options.createOnly ? 'Create' : 'Run';
  useEffect(() => host.title(options.image && !isCommand(options.image) ? `${verb} ${options.image}` : verb), [host, options.image, verb]);
  // What is wrong can be further down than anybody can see.
  useEffect(() => form.current?.querySelector<HTMLElement>('[data-problem] :is(input, select)')?.focus(), [attempts]);

  const local = useLocalImage(docker, options.image, images);
  const around = useAround(useDetails(containers));
  const name = options.image.trim();
  const look = useLook(name && !isCommand(name) && options.pull !== 'never' ? name : undefined);
  const found = look?.image === name && 'look' in look ? look.look : undefined;
  /** What the image has filled in. As long as nobody has changed it, another image can change it, too. */
  const filled = useRef(bodyOf(options));
  const passwords = useMadeUp(options, around.volumes, setDraft);
  const wantsDefaults = !container && !isOptions(state) && !(image && isCommand(image));
  useEffect(() => {
    if (!found || !wantsDefaults) return;
    const before = filled.current;
    if (bodyOf(options) !== before) return;
    const isLate = { now: false };
    void (async () => {
      const kept = await cauldron.keptPasswords().catch(() => ({}));
      if (isLate.now || edited.current.wholeCommand) return;
      const plan = planOf(name, found, { ...around, passwords: kept });
      const { asks } = withRunDefaults(plan, defaults);
      // Only generated passwords follow the data volume. Home references stay references.
      const { environment, volumes } = edited.current;
      const offered = environment ? [] : passwords.offer({ ...plan, asks });
      const next = { ...plan.options, ...runRows({ ...plan.options, environment: offered }, defaults) };
      filled.current = bodyOf(next);
      // Somebody can have typed a letter since `options` was drawn.
      setDraft((now) => bodyOf(now) !== before ? now : {
        ...next,
        environment: environment ? now.environment : next.environment,
        volumes: volumes ? now.volumes : next.volumes,
      });
    })();
    return () => void (isLate.now = true);
    // Only a new answer changes it, and not what others do meanwhile.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [found]);
  const others = replacement ? containers.filter((each) => each.Id !== replacement.id) : containers;
  const problems = useMemo(() => {
    // A promoted replacement already owns the name while submission is locked.
    const reserved = doing || mustChoose ? replacement?.name : undefined;
    const found = { ...conflicts(options, others, reserved), ...problemsIn(options) };
    if (replacement && options.name !== replacement.name) found.name = `Replacement requires the name ${replacement.name}.`;
    return found;
  }, [options, others, replacement, doing, mustChoose]);
  const shown = strict ? problems : withoutEmptyFields(problems, options);

  const run = async () => {
    if (mustChoose || submitting.current) return;
    setAttempts((now) => now + 1);
    setError(undefined);
    if (doing || isStarting || invalidCommand || copy !== 'ready' || Object.keys(problems).length > 0) return;
    const { signal } = (submitting.current = new AbortController());
    setDoing(true);
    try {
      await submitRun({ docker, host, local: !!local, replace: replacement?.id, startPull, onRun, signal }, options, passwords.namesIn(options.environment));
    } catch (error) {
      if (error instanceof ReplacementError) setMustChoose(true);
      setError(messageOf(error));
      forget();
    } finally {
      submitting.current = undefined;
      setDoing(false);
    }
  };

  // There is a state after a reload of the page. The command has already run then.
  const hasBegun = useRef(state !== undefined);
  const isReady = known.has('container') && copy === 'ready';
  useEffect(() => {
    if (!startsNow || !isReady || hasBegun.current) return;
    hasBegun.current = true;
    void run();
  });

  if (copy === 'loading') return <Waiting label="Loading container" />;
  if (copy === 'failed') return <p className={styles.failed} role="alert">Cannot read container settings.</p>;
  if (pull && pull.status !== 'done') {
    return (
      <div className={styles.page}>
        <header>
          <h1>{pull.image}</h1>
          {pull.status === 'running' ? (
            <Button look="outlined" icon="close" onClick={cancel}>
              Cancel
            </Button>
          ) : (
            <Button look="outlined" icon="back" onClick={forget}>
              Back
            </Button>
          )}
        </header>
        <p className={pull.status === 'failed' ? styles.failed : styles.soft} role="status">
          {pull.status === 'running' ? `Pulling, ${Math.floor(pull.picture.progress * 100)}%` : pull.status === 'cancelled' ? 'Cancelled' : pull.error}
        </p>
        {pull.status === 'failed' && <DownloadActions text={pull.error} />}
        <PullStrata layers={pull.picture.layers} />
      </div>
    );
  }
  return (
    <form
      ref={form}
      className={styles.page}
      onSubmit={(event) => {
        event.preventDefault();
        void run();
      }}
      onKeyDown={(event) => event.key === 'Enter' && (event.metaKey || event.ctrlKey) && void run()}
    >
      <header>
        <div className={styles.title}>
          <h1>{source ? `Duplicate ${source.name}` : name && !isCommand(name) ? `${verb} ${name}` : `${verb} container`}</h1>
          <p>{aboutImage(descriptionOf(name.replace(/:[\w.-]+$/, '')), found ?? (local && { isHere: true, download: 0 }), look?.image === name && 'none' in look)}</p>
        </div>
        {source && (
          <Check
            checked={!!replacement}
            onChange={(on) => {
              if (doing || isStarting) return;
              setReplacement(on ? source : undefined);
              setMustChoose(false);
              setError(undefined);
              setDraft((now) => ({ ...now, name: on ? source.name : freeName(source.name, containers) }));
            }}
          >
            Replace {source.name}
          </Check>
        )}
        <Button look="solid" icon="start" type="submit" disabled={doing || isStarting || invalidCommand || mustChoose}>
          {doing || isStarting ? (options.createOnly ? 'Creating…' : 'Starting…') : verb}
        </Button>
      </header>
      {replacement && !mustChoose && (
        <p className={styles.soft}>Original <code>{backupName(replacement.name, replacement.id)}</code> · Shared volumes are not backed up.</p>
      )}
      {(error ?? runProblem) && (
        <p className={styles.failed} role="alert">
          {error ?? runProblem}
          <DownloadActions text={error ?? runProblem} />
          {mustChoose && <Button type="button" onClick={() => host.do({ action: 'open', view: 'containers', params: {} })}>Open Containers</Button>}
        </p>
      )}
      {showCommand && <CommandField options={options} onChange={edit} draft={command} onDraft={setCommand} />}
      <RunForm options={options} draft={draft} onChange={edit} problems={shown} strict={strict} own={found?.config ?? local?.Config} asked={(around.asked[name.replace(/:[\w.-]+$/, '')] ?? [])} aboutPassword={passwords.about} />
    </form>
  );
}

/** Lists have independent edit flags, even after removal of the last row. */
const bodyOf = ({ image: _, environment: _environment, volumes: _volumes, ...body }: RunOptions): string => JSON.stringify(body);

/** What a view remembers can be from an earlier version of it. */
const isOptions = (state: unknown): state is RunOptions & { duplicateOf?: DuplicateSource } => typeof state === 'object' && state !== null && 'ports' in state;

/** `The Apache HTTP Server Project · 58 MB download` */
function aboutImage(description: string, look: Pick<ImageLook, 'isHere' | 'download'> | undefined, isMissing: boolean): string {
  if (isMissing) return 'No such image, or it needs a login';
  return [description, look && (look.isHere ? 'Pulled' : `${bytes(look.download)} download`)].filter(Boolean).join(' · ');
}

function useCopyOf(docker: DockerClient, source: DuplicateSource | undefined, wanted: boolean, onChange: (options: RunOptions) => void) {
  const { containers } = useLists();
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>(wanted ? 'loading' : 'ready');
  useEffect(() => {
    if (!wanted || status !== 'loading') return;
    if (!source) return setStatus('failed');
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      const details = await docker.containers.inspect(source.id, { signal });
      if (details.Id !== source.id || details.Name !== '/' + source.name) throw new Error('Original container changed.');
      const image = await docker.images.inspect(details.Image, { signal }).catch(() => undefined);
      if (signal.aborted) return;
      const options = fromContainer(details, image);
      onChange({ ...options, name: freeName(options.name, containers) });
      setStatus('ready');
    };
    load().catch(() => { if (!signal.aborted) setStatus('failed'); });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docker, source, wanted, status]);
  return status;
}

/** `web`, `web-2`, `web-3` and so on. */
function freeName(name: string, containers: ContainerSummary[]): string {
  const taken = new Set(containers.map(nameOf));
  const base = name.replace(/-\d+$/, '');
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** The image, if it is here. Its settings help to fill in the form. */
function useLocalImage(docker: DockerClient, name: string, images: unknown): ImageDetails | undefined {
  const [found, setFound] = useState<{ name: string; details: ImageDetails | undefined }>();
  useEffect(() => {
    const wanted = name.trim();
    if (!wanted) return setFound(undefined);
    const stopped = new AbortController();
    const timer = setTimeout(() => {
      docker.images.inspect(wanted, { signal: stopped.signal }).then(
        (details) => setFound({ name, details }),
        () => stopped.signal.aborted || setFound({ name, details: undefined }),
      );
    }, 150);
    return () => {
      clearTimeout(timer);
      stopped.abort();
    };
  }, [docker, name, images]);
  return found?.name === name ? found.details : undefined;
}

/** Names and ports that somebody else has. */
function conflicts({ name, ports }: RunOptions, containers: ContainerSummary[], reserved?: string): Problems {
  const problems: Problems = {};
  if (name && name !== reserved && containers.some((each) => nameOf(each) === name)) problems.name = 'Name already in use';
  ports.forEach(({ outside, inside }, i) => {
    const port = Number(outside.split(':').at(-1));
    const protocol = inside.split('/')[1] ?? 'tcp';
    const user = port && containers.find(({ State, Ports }) => State === 'running' && Ports?.some(({ PublicPort, Type }) => PublicPort === port && Type === protocol));
    if (user) problems[`ports.${i}`] = `${nameOf(user)} uses port ${port}`;
  });
  return problems;
}

function withoutEmptyFields(problems: Problems, { image }: RunOptions): Problems {
  const { image: missing, ...rest } = problems;
  return image.trim() && missing ? problems : rest;
}
