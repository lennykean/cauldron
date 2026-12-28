// Compose files in the editor: what is wrong with them, while somebody types, and buttons that start and stop what
// they describe. The engine reads the files, so the editor and `cauldron compose` always agree.

import * as vscode from 'vscode';
import { ApiError, type CauldronClient, type DockerClient, type FilePlace, type ProjectCheck, type ProjectContainer, type ProjectEvent, type ProjectFiles, type ProjectProblem, type ProjectSummary, type ServiceOutline } from '@cauldron/api-client';
import { messageOf, pageOf, type DockerStore } from '@cauldron/shared';
import { isActive, otherStop } from '../../../desktop/src/model/ending.ts';
import { failureOf, takenPort, whyTaken, type TakenPort } from '../../../desktop/src/model/making.ts';
import { hasFailed, Operations, reasonOf, titleOf } from '../../../desktop/src/model/operations.ts';
import { placeOfService } from './compose-schema.ts';
import { ComposeWords } from './compose-words.ts';
import { mayEnd } from './ending.ts';
import { addressIn, placeOf } from './folders.ts';
import { closeMessage, showError, withoutLinks } from './messages.ts';
import type { ViewHost } from './view-host.ts';

const SELECTOR = ['container', 'volume', 'file'].map((scheme) => ({ language: 'dockercompose', scheme }));
/** The names that Docker Compose looks for itself. */
const MAIN_FILES = '{compose,docker-compose}.{yaml,yml}';
/** A check begins when nobody has typed for so long, in milliseconds. */
const PAUSE = 300;
const STOP_AND_RETRY = 'Stop and Retry';
const ANY_ADDRESS = new Set(['', '0.0.0.0', '::']);
const TOO_SLOW_WARNING = 'Checking this project took too long, so what is shown may be outdated.';
const isTimeout = (error: unknown): boolean => error instanceof ApiError && error.status === 504;

interface Checked {
  /** How to ask for the same project again. */
  project: ProjectFiles;
  check: ProjectCheck;
}

/** A service that has not started, and why. */
interface Failed {
  service: string | undefined;
  text: string;
}

interface Conflict {
  project: string;
  service: string;
  port: string;
  name: string;
  id: string;
}

export class ComposeFiles implements vscode.CodeLensProvider, vscode.Disposable {
  readonly #cauldron: CauldronClient;
  readonly #docker: DockerClient;
  readonly #store: DockerStore;
  readonly #host: ViewHost;
  readonly #operations: Operations;
  readonly #ending = new AbortController();
  /** By the address of the open file. */
  readonly #checked = new Map<string, Checked>();
  /** Files whose last check timed out, kept separate so known buttons and files stay. */
  readonly #slow = new Map<string, string>();
  /** By project, until it is started again. */
  readonly #failed = new Map<string, Failed[]>();
  /** What the last message about a project says. */
  readonly #said = new Map<string, string>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #problems = vscode.languages.createDiagnosticCollection('compose');
  readonly #changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.#changed.event;
  readonly #registrations: vscode.Disposable[];

  constructor({ cauldron, docker, store }: { cauldron: CauldronClient; docker: DockerClient; store: DockerStore }, host: ViewHost) {
    this.#cauldron = cauldron;
    this.#docker = docker;
    this.#store = store;
    this.#host = host;
    this.#operations = new Operations(cauldron, this.#ending.signal);
    const { projects, shown, supported } = this.#operations;
    for (const { subscribe } of [projects, shown, supported]) subscribe(() => this.#changed.fire());
    supported.subscribe(() => vscode.workspace.textDocuments.forEach((document) => this.#checkSoon(document, 0)));

    const command = (name: string, run: (file: vscode.Uri, services?: string[]) => Promise<void>) =>
      vscode.commands.registerCommand(`cauldron.${name}Project`, async (chosen?: vscode.Uri, services?: unknown) => {
        // The explorer adds the list of all selected files.
        const names = Array.isArray(services) && typeof services[0] === 'string' ? services : undefined;
        try {
          const file = chosen ?? (await this.#chooseFile());
          if (file) await run(file, names);
        } catch (error) {
          showError(messageOf(error));
        }
      });
    const words = new ComposeWords(store);
    this.#registrations = [
      vscode.languages.registerCodeLensProvider(SELECTOR, this),
      vscode.languages.registerCodeActionsProvider(SELECTOR, { provideCodeActions: correct }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
      vscode.languages.registerCompletionItemProvider(SELECTOR, words, ' ', ':', '/'),
      vscode.languages.registerHoverProvider(SELECTOR, words),
      // Whatever belongs to a key begins further right.
      vscode.languages.setLanguageConfiguration('dockercompose', {
        onEnterRules: [{ beforeText: /^\s*(- +)*[\w."'-]+:\s*$/, action: { indentAction: vscode.IndentAction.Indent } }],
      }),
      vscode.workspace.onDidOpenTextDocument((document) => this.#checkSoon(document, 0)),
      vscode.workspace.onDidChangeTextDocument(({ document }) => this.#checkReaders(document)),
      vscode.workspace.onDidCloseTextDocument((document) => this.#forget(document)),
      command('start', (file, services) => this.#start(file, services)),
      command('stop', (file, services) => this.#stop(file, services)),
      command('restart', (file, services) => this.#restart(file, services)),
      command('remove', (file) => this.#remove(file)),
      vscode.commands.registerCommand('cauldron.makeWayForProject', (file: vscode.Uri, conflict: Conflict) =>
        this.#makeWay(file, conflict).catch((error) => showError(messageOf(error)))),
      // Whoever has the port can go away in the meantime.
      { dispose: store.subscribe(() => this.#failed.size > 0 && this.#changed.fire()) },
    ];
  }

  dispose(): void {
    this.#ending.abort();
    for (const timer of this.#timers.values()) clearTimeout(timer);
    for (const registration of this.#registrations) registration.dispose();
    this.#problems.dispose();
    this.#changed.dispose();
  }

  // What is wrong

  #checkSoon(document: vscode.TextDocument, pause = PAUSE): void {
    if (!vscode.languages.match(SELECTOR, document) || !this.#operations.supported.get()) return;
    const key = document.uri.toString();
    clearTimeout(this.#timers.get(key));
    this.#timers.set(key, setTimeout(() => void this.#update(document), pause));
  }

  /** A project also reads other files, such as `.env`. */
  #checkReaders(changed: vscode.TextDocument): void {
    this.#checkSoon(changed);
    for (const document of vscode.workspace.textDocuments) {
      const known = this.#checked.get(document.uri.toString());
      if (document !== changed && known && filesOf(known).includes(changed.uri.toString())) this.#checkSoon(document);
    }
  }

  async #update(document: vscode.TextDocument): Promise<void> {
    const { version } = document;
    const key = document.uri.toString();
    let checked: Checked | undefined;
    try {
      checked = await this.#check(document.uri);
    } catch (error) {
      if (document.isClosed || document.version !== version) return;
      if (isTimeout(error)) {
        this.#slow.set(key, TOO_SLOW_WARNING);
        this.#showProblems();
      }
      return;
    }
    // Somebody has typed in the meantime. The next check has begun already.
    if (document.isClosed || document.version !== version || !checked) return;
    this.#slow.delete(key);
    this.#checked.set(key, checked);
    this.#showProblems();
    this.#changed.fire();
  }

  #forget(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    clearTimeout(this.#timers.get(key));
    this.#timers.delete(key);
    const hadChecked = this.#checked.delete(key);
    const hadSlow = this.#slow.delete(key);
    if (hadChecked || hadSlow) this.#showProblems();
  }

  /** Reads the project of this file as it is in the editor, saved or not. */
  async #check(file: vscode.Uri): Promise<Checked | undefined> {
    const [place, path] = placeOf(file);
    if ('host' in place) return undefined;
    const project = { ...place, folder: path.slice(0, path.lastIndexOf('/')) || '/' };
    const contents = unsavedIn(place);
    const check = async (files?: string[]): Promise<Checked> => {
      const wanted = files ? { ...project, files } : project;
      return { project: wanted, check: await this.#cauldron.projects.check({ ...wanted, contents }, { signal: this.#ending.signal }) };
    };

    // `compose.override.yaml` and included files belong to the project of their folder.
    const main = await check().catch((error) => {
      if (isTimeout(error)) throw error;
      return undefined;
    });
    if (main?.check.files.includes(path)) return main;
    const alone = await check([path]);
    if (!main || errorsIn(alone).length === 0) return alone;
    // `compose.prod.yaml` often only has what is different from `compose.yaml`.
    const together = await check([...main.check.files.filter((name) => /\.ya?ml$/.test(name)), path]);
    return errorsIn(together).length < errorsIn(alone).length ? together : alone;
  }

  #showProblems(): void {
    const found = new Map<string, Map<string, vscode.Diagnostic>>();
    for (const [document, { project, check }] of this.#checked) {
      for (const problem of check.problems) {
        const file = problem.range ? addressIn(project, problem.range.file).toString() : document;
        const { message, severity } = problem;
        const diagnostic = new vscode.Diagnostic(rangeOf(problem), message, severity === 'error' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
        diagnostic.source = 'compose';
        // Two open files of a project have the same problems.
        found.set(file, (found.get(file) ?? new Map()).set(JSON.stringify([diagnostic.range, message]), diagnostic));
      }
    }
    for (const [document, message] of this.#slow) {
      const diagnostic = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 0), message, vscode.DiagnosticSeverity.Warning);
      diagnostic.source = 'compose';
      found.set(document, (found.get(document) ?? new Map()).set(JSON.stringify([diagnostic.range, message]), diagnostic));
    }
    const before = [...this.#problems].map(([uri]) => uri);
    this.#problems.set([
      ...before.filter((uri) => !found.has(uri.toString())).map((uri): [vscode.Uri, undefined] => [uri, undefined]),
      ...[...found].map(([file, diagnostics]): [vscode.Uri, vscode.Diagnostic[]] => [vscode.Uri.parse(file), [...diagnostics.values()]]),
    ]);
  }

  // The buttons above the services

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const checked = this.#checked.get(document.uri.toString());
    if (!checked || !checked.check.name) return [];
    const { name, services } = checked.check;
    const [, path] = placeOf(document.uri);
    const project = this.#operations.projects.get()?.find((project) => project.name === name);
    const lines = document.getText().split('\n');
    const title = Math.max(0, lines.findIndex((line) => /^services\s*:/.test(line)));
    const here = services.flatMap((service) => {
      const place = service.range.file === path ? { line: service.range.line - 1, column: service.range.column - 1 } : placeOfService(lines, service.name);
      return place ? [{ service, ...place }] : [];
    });
    return [
      ...this.#projectButtons(document.uri, name, project).map((command) => new vscode.CodeLens(new vscode.Range(title, 0, title, 0), command)),
      ...here.flatMap(({ service, line: at, column }) => {
        const line = new vscode.Range(at, column, at, column);
        const containers = project?.containers.filter((container) => container.service === service.name) ?? [];
        const commands = [...this.#failureButtons(document.uri, name, service.name), ...serviceButtons(document.uri, service, containers)];
        return commands.map((command) => new vscode.CodeLens(line, command));
      }),
    ];
  }

  #projectButtons(file: vscode.Uri, name: string, project: ProjectSummary | undefined): vscode.Command[] {
    const operation = this.#operations.shown.get().find((operation) => operation.project === name && !operation.end);
    if (operation) return [{ title: `$(loading~spin) ${titleOf(operation)}`, tooltip: 'Show Containers', command: 'cauldron.showContainers' }];
    const containers = project?.containers ?? [];
    const runs = containers.some(({ state }) => state === 'running');
    const start = { command: 'cauldron.startProject', arguments: [file] };
    return [
      runs
        ? { title: '$(play) Apply Changes', tooltip: 'cauldron compose up', ...start }
        : { title: '$(play) Start', tooltip: 'cauldron compose up', ...start },
      ...(runs ? [{ title: '$(debug-stop) Stop', tooltip: 'cauldron compose stop', command: 'cauldron.stopProject', arguments: [file] }] : []),
      ...(containers.length > 0 ? [{ title: '$(trash) Remove…', tooltip: 'cauldron compose down', command: 'cauldron.removeProject', arguments: [file] }] : []),
    ];
  }

  /** Right above the lines with the port, because that is where somebody changes it. */
  #failureButtons(file: vscode.Uri, project: string, service: string): vscode.Command[] {
    const failed = this.#failed.get(project)?.find((one) => one.service === service);
    const taken = failed && takenPort(failed.text, this.#store.getSnapshot().containers);
    if (!taken?.by) return [];
    const conflict = this.#conflict(project, service, taken);
    return [
      { title: `$(error) ${whyTaken(taken).replace(/\.$/, '')}`, tooltip: 'Show Containers', command: 'cauldron.showContainers' },
      ...(conflict ? [{ title: `$(debug-stop) ${STOP_AND_RETRY}`, tooltip: `Stop ${conflict.name}, then start ${service}`, command: 'cauldron.makeWayForProject', arguments: [file, conflict] }] : []),
    ];
  }

  // The commands

  async #start(file: vscode.Uri, services?: string[]): Promise<void> {
    const { project, check } = await this.#saved(file);
    const [error] = errorsIn({ check });
    if (error) return this.#reveal(file, project, error);
    const name = check.name!;
    // The page of such a project has the same button, which also remembers what it has applied.
    const isKept = !services && (await this.#onlyRuns(name, project));
    const done = isKept ? this.#apply(file, name) : this.#run(name, 'up', () => this.#cauldron.projects.up(project, { detach: true, services }), file);
    // Whoever starts a single service is busy with something else.
    if (!services) await this.#host.open(whatToShow(check), { beside: true, keepsFocus: true });
    await done;
  }

  async #stop(file: vscode.Uri, services?: string[]): Promise<void> {
    const name = await this.#nameOf(file);
    await this.#run(name, 'stop', () => this.#cauldron.projects.stop({ name }, { services }));
  }

  async #restart(file: vscode.Uri, services?: string[]): Promise<void> {
    const name = await this.#nameOf(file);
    await this.#run(name, 'restart', () => this.#cauldron.projects.restart({ name }, { services }));
  }

  async #remove(file: vscode.Uri): Promise<void> {
    const name = await this.#nameOf(file);
    const choice = await vscode.window.showWarningMessage(withoutLinks(`Remove the containers and networks of ${name}?`), { modal: true, detail: 'Volumes and files stay.' }, 'Remove');
    if (choice === 'Remove') await this.#run(name, 'down', () => this.#cauldron.projects.down({ name }));
  }

  async #onlyRuns(name: string, files: ProjectFiles): Promise<boolean> {
    const volume = 'volume' in files ? files.volume : undefined;
    const all = await this.#cauldron.environments.list({ signal: this.#ending.signal }).catch(() => []);
    return !!volume && all.some((one) => one.name === name && one.volume === volume && one.runsOnly);
  }

  /** The views show how far it is. */
  async #run(project: string, command: string, events: () => Promise<ReadableStream<ProjectEvent>>, file?: vscode.Uri): Promise<void> {
    this.#hasFailed(project, []);
    const operation = await this.#operations.start(project, command, events);
    if (!hasFailed(operation)) return;
    const text = reasonOf(operation);
    const services = operation.steps.filter(({ kind, status }) => kind === 'container' && status === 'error');
    this.#hasFailed(project, services.length > 0 ? services.map(({ service }) => ({ service, text })) : [{ service: undefined, text }]);
    await this.#sayWhy(project, titleOf(operation), text, file);
  }

  async #apply(file: vscode.Uri, name: string): Promise<void> {
    this.#hasFailed(name, []);
    let error: string | undefined;
    for await (const event of await this.#cauldron.environments.rebuild(name)) if (event.type === 'end') error = event.error;
    const all = await this.#cauldron.environments.list({ signal: this.#ending.signal });
    const failed = all.find((one) => one.name === name)?.containers.filter(({ state, kept }) => state === 'failed' || kept) ?? [];
    this.#hasFailed(name, failed.map(({ service, kept, problem, text }) => ({ service: service ?? undefined, text: kept ?? problem?.text ?? text })));
    const [first] = failed;
    if (first) await this.#sayWhy(name, `${first.name} did not start`, first.kept ?? failureOf(first).reason ?? first.text, file, first.kept ?? first.problem?.text);
    else if (error) showError(`Could not apply the changes to ${name}: ${error}`);
  }

  /** Without a reason, somebody tries again, and what the last message said is over. */
  #hasFailed(project: string, failed: Failed[]): void {
    const said = this.#said.get(project);
    if (said !== undefined) closeMessage(said);
    this.#said.delete(project);
    if (failed.length > 0) this.#failed.set(project, failed);
    else this.#failed.delete(project);
    this.#changed.fire();
  }

  /** Short enough for the corner of the window, and with what helps. `exact` is what the engine has said. */
  async #sayWhy(project: string, title: string, reason: string, file: vscode.Uri | undefined, exact = reason): Promise<void> {
    const { containers } = this.#store.getSnapshot();
    const taken = takenPort(exact, containers);
    if (!taken) {
      this.#said.set(project, `${title}: ${reason}`);
      return showError(`${title}: ${reason}`);
    }
    const service = this.#failed.get(project)?.find((one) => takenPort(one.text)?.port === taken.port)?.service;
    const runs = containers.some(({ State, Labels }) => State === 'running' && Labels?.['com.docker.compose.project'] === project && Labels['com.docker.compose.service'] === service);
    const text = `${whyTaken(taken)} ${service ?? project} ${runs ? 'runs unchanged' : 'did not start'}.`;
    const conflict = file && this.#conflict(project, service, taken);
    this.#said.set(project, text);
    const choice = await vscode.window.showErrorMessage(withoutLinks(text), ...(conflict ? [STOP_AND_RETRY] : []));
    if (choice === STOP_AND_RETRY && file && conflict) await this.#makeWay(file, conflict);
  }

  #conflict(project: string, service: string | undefined, { by, port }: TakenPort): Conflict | undefined {
    if (!by || !service) return;
    const holder = otherStop(this.#store.getSnapshot().containers, by, { port })?.containers[0];
    if (holder?.Id) return { project, service, port, name: by, id: holder.Id };
  }

  /** A button can outlive its failure, and a name can pass to another container. */
  async #makeWay(file: vscode.Uri, { project, service, port, name, id }: Conflict): Promise<void> {
    const { signal } = this.#ending;
    const owner = async () => {
      const [{ check }, all] = await Promise.all([this.#find(file), this.#docker.containers.list({ all: true, signal })]);
      const holder = otherStop(all, name, { port })?.containers[0];
      const failure = this.#failed.get(project)?.find((one) => one.service === service && takenPort(one.text)?.port === port);
      if (!holder || holder.Id !== id || !failure || takenPort(failure.text, all)?.by !== name) throw new Error(`Port ${port} changed.`);
      const requested = check.services.find((one) => one.name === service && one.enabled && one.scale > 0);
      if (check.name !== project || errorsIn({ check }).length || !requested) throw new Error('The project changed.');
      const matches = all.filter((container) => isActive(container) && container.Ports?.some(({ IP, PublicPort, Type }) => {
        if (String(PublicPort) !== port) return false;
        return requested.ports.some(({ address, published, protocol }) => {
          const overlaps = IP === address || ANY_ADDRESS.has(address) || (IP !== undefined && ANY_ADDRESS.has(IP));
          return published === port && Type === protocol && overlaps;
        });
      }));
      if (matches.length !== 1 || matches[0] !== holder) throw new Error(`Port ${port} changed.`);
      return holder;
    };
    const holder = await owner();
    if (!(await mayEnd({ docker: this.#docker, cauldron: this.#cauldron }, 'stop', holder))) return;
    await owner();
    if (signal.aborted) return;
    await this.#docker.containers.stop(id);
    this.#hasFailed(project, []);
    await this.#start(file);
  }

  /** The project, with everything saved that belongs to it. */
  async #saved(file: vscode.Uri): Promise<Checked> {
    const checked = await this.#find(file);
    const files = filesOf(checked);
    await Promise.all(vscode.workspace.textDocuments.filter((document) => document.isDirty && files.includes(document.uri.toString())).map((document) => document.save()));
    return checked;
  }

  async #nameOf(file: vscode.Uri): Promise<string> {
    const { check } = await this.#find(file);
    if (check.name) return check.name;
    throw new Error(errorsIn({ check })[0]?.message ?? 'The project has no name');
  }

  async #find(file: vscode.Uri): Promise<Checked> {
    if (this.#operations.supported.get() === false) throw new Error('This Docker does not support projects');
    const checked = await this.#check(file);
    if (!checked) throw new Error(`${file.path} is not a Compose file`);
    return checked;
  }

  async #reveal(file: vscode.Uri, project: ProjectFiles, problem: ProjectProblem): Promise<void> {
    const uri = problem.range ? addressIn(project, problem.range.file) : file;
    await vscode.window.showTextDocument(uri, { selection: rangeOf(problem) });
    showError(problem.message);
  }

  /** The file in front, or the one in the explorer. */
  async #chooseFile(): Promise<vscode.Uri | undefined> {
    const active = vscode.window.activeTextEditor?.document;
    if (active && vscode.languages.match(SELECTOR, active)) return active.uri;
    const found = await vscode.workspace.findFiles(`**/${MAIN_FILES}`, '**/node_modules/**', 100);
    if (found.length < 2) {
      if (found.length === 0) throw new Error('No open folder has a Compose file');
      return found[0];
    }
    const choices = found.map((uri) => ({ label: vscode.workspace.asRelativePath(uri, true), uri }));
    return (await vscode.window.showQuickPick(choices, { placeHolder: 'Select a project' }))?.uri;
  }
}

/** Takes the engine's word for a typing mistake: "did you mean 'command'?" */
function correct({ uri }: vscode.TextDocument, _range: vscode.Range, { diagnostics }: vscode.CodeActionContext): vscode.CodeAction[] {
  return diagnostics.flatMap((diagnostic) => {
    const [, word] = /did you mean '([^']+)'/.exec(diagnostic.message) ?? [];
    if (diagnostic.source !== 'compose' || !word) return [];
    const action = new vscode.CodeAction(`Change to ${word}`, vscode.CodeActionKind.QuickFix);
    action.edit = new vscode.WorkspaceEdit();
    action.edit.replace(uri, diagnostic.range, word);
    return Object.assign(action, { diagnostics: [diagnostic], isPreferred: true });
  });
}

const errorsIn = ({ check }: Pick<Checked, 'check'>): ProjectProblem[] => check.problems.filter(({ severity }) => severity === 'error');

/** The addresses of everything that the project consists of. */
const filesOf = ({ project, check }: Checked): string[] => check.files.map((path) => addressIn(project, path).toString());

function unsavedIn(place: FilePlace): Record<string, string> {
  const wanted = addressIn(place, '/');
  const unsaved = vscode.workspace.textDocuments.filter(({ uri, isDirty }) => isDirty && uri.scheme === wanted.scheme).map((document) => ({ document, at: placeOf(document.uri) }));
  return Object.fromEntries(unsaved.filter(({ at: [other] }) => addressIn(other, '/').toString() === wanted.toString()).map(({ document, at: [, path] }) => [path, document.getText()]));
}

function rangeOf({ range }: ProjectProblem): vscode.Range {
  return range ? new vscode.Range(range.line - 1, range.column - 1, range.endLine - 1, range.endColumn - 1) : new vscode.Range(0, 0, 0, 0);
}

function serviceButtons(file: vscode.Uri, { name }: ServiceOutline, containers: ProjectContainer[]): vscode.Command[] {
  const [running] = containers.filter(({ state }) => state === 'running');
  const [any] = containers;
  const logs = (title: string, { id }: ProjectContainer) => ({ title, tooltip: `What ${name} has printed`, command: 'cauldron.showLogs', arguments: [id] });
  if (!running) {
    return [
      { title: '$(play) Start', tooltip: `cauldron compose up ${name}`, command: 'cauldron.startProject', arguments: [file, [name]] },
      ...(any && any.state !== 'created' ? [logs(any.exitCode === 0 ? '$(output) Logs' : `$(error) Exited with ${any.exitCode}`, any)] : []),
    ];
  }
  const ports = [...new Set(containers.flatMap(({ ports }) => ports).flatMap(({ published, protocol }) => (published && protocol === 'tcp' ? [published] : [])))];
  return [
    logs(running.health === 'unhealthy' ? '$(warning) Unhealthy' : '$(output) Logs', running),
    { title: '$(terminal) Terminal', tooltip: `Shell in ${name}`, command: 'cauldron.openTerminal', arguments: [running.id] },
    { title: '$(debug-restart) Restart', tooltip: `cauldron compose restart ${name}`, command: 'cauldron.restartProject', arguments: [file, [name]] },
    ...ports.map((port) => ({
      title: `$(open-preview) localhost:${port}`,
      tooltip: 'Open to the Side',
      command: 'cauldron.show',
      arguments: [{ view: 'preview', params: { address: `http://localhost:${port}` } }, { beside: true }],
    })),
  ];
}

/** Next to the file: the app itself if it has a page, and it says there how far it is until then. */
function whatToShow({ name, services }: ProjectCheck): Parameters<ViewHost['open']>[0] {
  const port = pageOf(services);
  if (!port) return { view: 'containers', params: {} };
  return { view: 'preview', params: { address: `http://localhost:${port}`, project: name! } };
}
