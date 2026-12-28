// Somebody clicks next to a line number, and a program that runs already stops there: nobody has to start it again, or
// to know how a debugger gets to it.

import { posix } from 'node:path';
import * as vscode from 'vscode';
import { CauldronClient, type MachineProcess } from '@cauldron/api-client';
import type { ContainerTools, Environment } from '../../../container-tools/api.ts';
import type { PythonContainers } from '../python/programs.ts';
import { containersOf, localOf, rootOf, type Container, type Root } from './containers.ts';
import { CHECKSUMS, findCopy } from './copies.ts';
import { Others, type Attacher } from './others.ts';
import { whoListens, type Address } from './ports.ts';
import type { StartKey } from '../start/key.ts';
import { Steps } from '../steps.ts';
import { keyOf, Newcomers } from './newcomers.ts';
import { findPrograms, isFrom, type Process, type Program } from './programs.ts';

/** For each number of a process: its file, its folder, and if it was started with a debugger. An empty line if not. */
const LOOK = `for pid; do
  readlink "/proc/$pid/exe" || echo
  readlink "/proc/$pid/cwd" || echo
  tr '\\0' '\\n' < "/proc/$pid/environ" | grep -m 1 -oE '^(VSCODE_INSPECTOR_OPTIONS|CAULDRON_DEBUG)=.' || echo
done`;
/** Milliseconds between two looks at what has started. */
const PAUSE = 1000;
/** Milliseconds until the line says that something is on its way. Before that, it would only flicker. */
const SOON = 300;
/** Milliseconds for which the line says that it works, or why not. */
const NEWS = 6000;
const PROBLEM = 20_000;

/** Where a program runs. Its files are named as in its container. */
type Placed = { container: Container; startedWithDebugger: boolean };
/** In a language that Cauldron has a debugger for. */
type Own = Program & Placed;
/** In one that an installed debugger knows. */
type Other = Omit<Program, 'language'> & Placed & { language: 'other'; by: Attacher };
type Found = Own | Other;
type IsWanted = (program: Found, process: MachineProcess) => boolean;
/** A program with a file of the editor, and where the project is for it. */
interface Match {
  program: Found;
  roots: Root[];
  /** The file in there is another one. */
  isOld?: boolean;
}
/** A file with a breakpoint, by its path. */
type Places = Map<string, vscode.Location>;

export class RunningPrograms implements vscode.Disposable {
  readonly #tools: ContainerTools;
  readonly #environment: Environment;
  readonly #cauldron: CauldronClient;
  readonly #python: PythonContainers;
  readonly #state: vscode.Memento;
  readonly #startKey: StartKey;
  /** For the languages that Cauldron has no debugger for. */
  readonly others: Others;
  readonly #news = vscode.window.createTextEditorDecorationType({});
  readonly #subscriptions: vscode.Disposable[];
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** While there are breakpoints. */
  #watch: AbortController | undefined;
  /** What this has connected before. Somebody could have disconnected it since. */
  readonly #met = new Set<string>();
  /** Sessions that run a program on purpose without a debugger. */
  readonly #withoutDebugger = new Set<vscode.DebugSession>();
  /** One after the other. The second click finds what the first one has connected. */
  #last: Promise<unknown> = Promise.resolve();

  constructor(tools: ContainerTools, environment: Environment, python: PythonContainers, state: vscode.Memento, startKey: StartKey) {
    this.#tools = tools;
    this.#environment = environment;
    this.#cauldron = new CauldronClient(tools.connection);
    this.#python = python;
    this.#state = state;
    this.#startKey = startKey;
    this.others = new Others(environment);
    this.#subscriptions = [
      vscode.debug.onDidChangeBreakpoints(({ added, changed }) => {
        this.#connect(placesOf([...added, ...changed]));
        this.#watchIfNeeded();
      }),
      vscode.debug.onDidStartDebugSession((session) => session.configuration.noDebug && this.#withoutDebugger.add(session)),
      vscode.debug.onDidTerminateDebugSession((session) => this.#withoutDebugger.delete(session)),
    ];
    this.#connect(placesOf(vscode.debug.breakpoints));
    this.#watchIfNeeded();
  }

  dispose(): void {
    this.#watch?.abort();
    for (const one of this.#subscriptions) one.dispose();
    this.#news.dispose();
  }

  #connect(places: Places, isWanted?: IsWanted): void {
    if (places.size) this.#last = this.#last.then(() => this.#connectAll(places, isWanted)).catch((error) => console.error('The debugger cannot look for programs', error));
  }

  /** A breakpoint also counts for what starts later. */
  #watchIfNeeded(): void {
    const isNeeded = placesOf(vscode.debug.breakpoints).size > 0;
    if (isNeeded === (this.#watch !== undefined)) return;
    if (!isNeeded) {
      this.#watch?.abort();
      this.#watch = undefined;
      return;
    }
    const watch = new AbortController();
    this.#watch = watch;
    this.#follow(watch.signal).catch((error) => {
      if (watch.signal.aborted) return;
      console.error('The debugger does not see any more what starts', error);
      this.#watch = undefined;
    });
  }

  async #follow(signal: AbortSignal): Promise<void> {
    const newcomers = new Newcomers();
    for await (const machine of await this.#cauldron.followMachine({ interval: PAUSE, signal })) {
      const isNew = new Set(newcomers.in(machine).map(keyOf));
      if (!isNew.size || this.#withoutDebugger.size) continue;
      this.#connect(placesOf(vscode.debug.breakpoints), (program, process) => isNew.has(keyOf(process)) && !program.startedWithDebugger && !this.#met.has(idOf(program)));
    }
  }

  async #connectAll(places: Places, isWanted: IsWanted = () => true): Promise<void> {
    const steps = new Steps();
    const programs = await this.find(isWanted);
    steps.done(`${programs.length} programs`);
    for (const [path, place] of places) await this.#connectFile(path, place, programs, isWanted, steps);
    steps.tell('To connect the debugger');
  }

  async #connectFile(path: string, place: vscode.Location, all: Own[], isWanted: IsWanted, steps: Steps): Promise<void> {
    const matches = [...await this.#matches(path, all), ...await this.#matchesOfOthers(place.uri, isWanted)];
    steps.done(`${matches.length} of them for ${posix.basename(path)}`);
    if (!matches.length) return;
    let isTold = false;
    const soon = setTimeout(() => {
      isTold = true;
      this.#tell(place, `connecting to ${nameOf(matches[0]!.program)}…`, 2 * PROBLEM);
    }, SOON);
    let isConnected = false;
    const failed: { program: Found; reason: Error }[] = [];
    await Promise.all(matches.map(async (match) => {
      const { program } = match;
      try {
        if (!(await this.#startKey.whileConnecting(() => this.#attach(match, path, vscode.workspace.getWorkspaceFolder(place.uri))))) return;
        steps.done(nameOf(program));
        this.#met.add(idOf(program));
        if (isConnected) return;
        // The others can take longer, or fail. The line does not wait for them.
        isConnected = true;
        clearTimeout(soon);
        await this.#tellFirst(place, program);
      } catch (error) {
        console.error('The debugger cannot connect to a program of', path, error);
        failed.push({ program, reason: error as Error });
      }
    }));
    clearTimeout(soon);
    if (isConnected) return;
    if (failed[0]) this.#tell(place, problemOf(failed[0].program, failed[0].reason), PROBLEM);
    // All of them have a debugger already.
    else if (isTold) this.#tell(place, '', 0);
  }

  /** The programs that run this file of the editor. */
  async #matches(path: string, programs: Own[]): Promise<Match[]> {
    const matches = await Promise.all(programs.map(async (program): Promise<Match[]> => {
      const { container: { service, roots } } = program;
      if (service === undefined) return (await isFrom(path, program, exists)) ? [{ program, roots }] : [];
      const mounted = rootOf(path, roots) && { roots, isOld: false };
      const { roots: known, isOld } = mounted ?? (await this.#copyOf(path, program)) ?? { roots: [] };
      const toLocal = (path: string | undefined) => path && localOf(path, known);
      return (await isFrom(path, { ...program, script: toLocal(program.script), cwd: toLocal(program.cwd) }, exists)) ? [{ program, roots: known, isOld }] : [];
    }));
    return matches.flat();
  }

  /** The same for a language that an installed debugger knows. */
  async #matchesOfOthers(file: vscode.Uri, isWanted: IsWanted): Promise<Match[]> {
    const by = await this.others.debuggerFor(file).catch(() => undefined);
    if (!by) return [];
    const { container } = this.#environment;
    const { processes } = await this.#cauldron.machine();
    const built = await this.others.builtFrom(file.path, processes);
    return built.flatMap(({ pid, program: path }): Match[] => {
      const process = processes.find((one) => one.container === container && one.pid === pid)!;
      const program: Other = { language: 'other', by, pid, watchers: [], name: posix.basename(path), script: undefined, cwd: undefined, ports: [], container: { id: container, name: container, isRunning: true, roots: [], published: [] }, startedWithDebugger: false };
      return isWanted(program, process) ? [{ program, roots: [] }] : [];
    });
  }

  async #copyOf(path: string, { container, script, cwd }: Own): Promise<{ roots: Root[]; isOld: boolean } | undefined> {
    // A file in a mounted folder is known, and is not a copy, even if it has the same content.
    const isCopied = (path: string) => localOf(path, container.roots) === undefined;
    const checksums = (environment: Environment) => async (paths: string[]) => (await output(environment, CHECKSUMS, paths)).split('\n').slice(0, paths.length).map((line) => line || undefined);
    const other = await this.#tools.open(container.id);
    const folders = [script && posix.dirname(script), cwd].flatMap((folder) => (folder ? [folder] : []));
    const copy = await findCopy(path, this.#environment.folder, folders, checksums(this.#environment), checksums(other), isCopied);
    return copy && { roots: [copy.root], isOld: !copy.isSame };
  }

  /** False if it has a debugger already. */
  async #attach({ program, roots, isOld }: Match, path: string, folder: vscode.WorkspaceFolder | undefined): Promise<boolean> {
    const { pid, watchers: [watcher], name, debugpy, container: { id, service } } = program;
    if (isOld) throw new OldCopy(`${service} runs an older copy of this file: build it again to stop here`);
    if (program.language === 'other') {
      await this.others.attach(program.by, pid, name, folder);
      return true;
    }
    if (program.language === 'python') {
      const programs = await this.#python.in(id);
      return debugpy ? programs.join({ port: debugpy, name, folder, roots }) : programs.attach({ pid, watcher, name, folder, roots });
    }
    const root = rootOf(path, roots);
    return (await vscode.commands.executeCommand<boolean>('cauldron.js-debug.attach', { container: id, pid, watcher, localRoot: root?.local, remoteRoot: root?.remote })) ?? false;
  }

  /** For an address in launch.json. */
  async whoListens(host: string, port: number): Promise<{ address?: Address; services: string[] }> {
    const [containers, { processes }] = await Promise.all([containersOf(this.#environment.container, this.#tools.docker), this.#cauldron.machine()]);
    return { address: whoListens(host, port, containers, processes), services: containers.flatMap(({ service }) => service ?? []) };
  }

  /**
   * Is there a service that runs this file already? Then the debugger goes there, and this returns its name. Rejects if
   * it cannot.
   */
  async leadTo(file: vscode.Uri): Promise<string | undefined> {
    const matches = (await this.#matches(file.path, await this.find())).filter(({ program }) => program.container.service !== undefined);
    // Those that run the file as it is come first.
    const match = matches.find(({ isOld }) => !isOld) ?? matches[0];
    if (!match) return undefined;
    await this.#attach(match, file.path, vscode.workspace.getWorkspaceFolder(file));
    this.#met.add(idOf(match.program));
    return nameOf(match.program);
  }

  /** The programs of the project that somebody could debug, in all of its containers. */
  async find(isWanted: IsWanted = () => true): Promise<Own[]> {
    const [containers, { processes }] = await Promise.all([containersOf(this.#environment.container, this.#tools.docker), this.#cauldron.machine()]);
    const found = await Promise.all(containers.map(async (container) => {
      try {
        const own = processes.filter((process) => process.container === container.id);
        const programs = await this.#look(container, own);
        return programs.filter((program) => isWanted(program, own.find(({ pid }) => pid === program.pid)!));
      } catch (error) {
        // It can have ended just now, or have no shell.
        console.warn('The debugger cannot look into', container.service ?? 'the container', error);
        return [];
      }
    }));
    return found.flat();
  }

  async #look(container: Container, processes: MachineProcess[]): Promise<Own[]> {
    // Nobody has to look into a database.
    if (!processes.some(({ command, name }) => /node|python/i.test(`${name} ${command}`))) return [];
    const environment = container.service === undefined ? this.#environment : await this.#tools.open(container.id);
    const lines = (await output(environment, LOOK, processes.map(({ pid }) => String(pid)))).split('\n');
    const programs = findPrograms(processes.map((process, at): Process => ({ ...process, file: lines[at * 3] || undefined, cwd: lines[at * 3 + 1] || undefined })));
    const withDebugger = new Set(processes.filter((_, at) => lines[at * 3 + 2]).map(({ pid }) => pid));
    return programs.map((program) => ({ ...program, container, startedWithDebugger: withDebugger.has(program.pid) }));
  }

  async #tellFirst(place: vscode.Location, program: Found): Promise<void> {
    // Who has used debuggers in containers before expects the opposite. Once is enough.
    const isFirst = !this.#state.get('knowsThatFilesStay');
    await this.#state.update('knowsThatFilesStay', true);
    this.#tell(place, `stops here in ${nameOf(program)}.${isFirst ? ' None of your files was changed for this.' : ''}`, NEWS);
  }

  /** At the line, because that is where somebody looks. */
  #tell({ uri, range }: vscode.Location, contentText: string, ms: number): void {
    const editor = vscode.window.visibleTextEditors.find(({ document }) => document.uri.toString() === uri.toString());
    if (!editor) return;
    const { end } = editor.document.lineAt(range.start.line).range;
    const after = { contentText, margin: '0 0 0 3em', color: new vscode.ThemeColor('editorCodeLens.foreground') };
    editor.setDecorations(this.#news, [{ range: new vscode.Range(end, end), renderOptions: { after } }]);
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => editor.setDecorations(this.#news, []), ms);
  }
}

/** `api`, or `server.js` in the container of this window. */
const nameOf = ({ name, container: { service } }: Found) => service ?? name.split(' ')[0]!;

/** What a script for `sh` prints. */
async function output(environment: Environment, script: string, args: string[]): Promise<string> {
  const { ended, stdout, stderr } = environment.spawn('sh', ['-c', script, 'sh', ...args], { cwd: '/' });
  const [text] = await Promise.all([new Response(stdout).text(), ended, stderr.cancel()]);
  return text;
}

/** The image has to be built again. */
class OldCopy extends Error {
  override name = 'OldCopy';
}

/** What somebody can do comes first, because the end of a long line is out of sight. */
const problemOf = (program: Found, { name, message }: Error) => (['PortTaken', 'OldCopy'].includes(name) ? message : `cannot stop here in ${nameOf(program)}: ${message}`);

/** The same for the next program of a watcher. */
const idOf = ({ container, pid, watchers: [watcher] }: Found) => `${container.id}:${watcher ?? pid}`;

const placesOf = (breakpoints: readonly vscode.Breakpoint[]): Places =>
  new Map(breakpoints.flatMap((one) => (one instanceof vscode.SourceBreakpoint && one.enabled && one.location.uri.scheme === 'file' ? [[one.location.uri.path, one.location]] : [])));

async function exists(path: string): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(vscode.Uri.file(path));
    return true;
  } catch {
    return false;
  }
}
