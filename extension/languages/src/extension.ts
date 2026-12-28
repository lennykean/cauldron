// Completion, definitions and errors for languages whose servers run in a container: see README.md.

import * as vscode from 'vscode';
import { CauldronClient } from '@cauldron/api-client';
import type { ContainerTools, Environment } from '../../container-tools/api.ts';
import { Commands } from './commands.ts';
import { LANGUAGES, languageOf, WITHOUT, type Language } from './languages.ts';
import { findPlace, isPlace, type Nowhere, type Place } from './place.ts';
import { Programs } from '../../container-tools/ready/programs.ts';
import { Server } from './server.ts';
import { Status } from './status.ts';

/** Milliseconds until a server ends that has no open file. It needs memory. */
const IDLE = 3 * 60_000;
/** Milliseconds after which it is worth looking again for a container: somebody could have started one. */
const PATIENCE = 10_000;

export async function activate({ extensionUri, subscriptions }: vscode.ExtensionContext): Promise<void> {
  const tools = await vscode.extensions.getExtension<ContainerTools>('cauldron.container-tools')?.activate();
  const environment = await tools?.environment;
  const servers = tools && environment ? new Servers(tools, environment, new Programs(new CauldronClient(tools.connection), async (name) => vscode.workspace.fs.readFile(vscode.Uri.joinPath(extensionUri, name)))) : undefined;
  if (servers) {
    subscriptions.push(servers, vscode.commands.registerCommand('cauldron.languages.others', (languages: string[]) => servers.stepBack(languages)));
    // Also asks to hear of changes. Another editor around this extension does not have the command.
    servers.stepBack(await vscode.commands.executeCommand<string[]>('_cauldron.languagesOfInstalled').then((languages) => languages ?? [], () => []));
  }
  subscriptions.push(
    vscode.commands.registerCommand('cauldron.languages.restart', () => servers?.restart()),
    vscode.commands.registerCommand('cauldron.languages.showLog', () => servers?.log.show()),
    vscode.commands.registerCommand('cauldron.languages.goToDefinition', () => goToDefinition(servers)),
  );
}

/** F12 where nothing answers it. VS Code would do nothing at all. */
async function goToDefinition(servers: Servers | undefined): Promise<void> {
  const document = vscode.window.activeTextEditor?.document;
  if (!document) return;
  const language = languageOf(document.languageId);
  if (language && servers) {
    const problem = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `${language.name} is starting` }, () => servers.prepare(document));
    if (problem === undefined) return void vscode.commands.executeCommand('editor.action.revealDefinition');
    return void vscode.window.showInformationMessage(problem);
  }
  const editor = vscode.window.activeTextEditor!;
  const word = document.getText(editor.selection.isEmpty ? document.getWordRangeAtPosition(editor.selection.active) : editor.selection);
  const search = word && `Search for “${word}”`;
  const name = WITHOUT[document.languageId] ?? (await nameOf(document.languageId));
  const chosen = await vscode.window.showInformationMessage(`Cauldron cannot find definitions in ${name} yet: only colors and the search work.`, ...(search ? [search] : []));
  if (chosen) await vscode.commands.executeCommand('workbench.action.findInFiles', { query: word, matchWholeWord: true, triggerSearch: true });
}

const nameOf = async (id: string) => (id === 'plaintext' ? 'this file' : id);

class Servers implements vscode.Disposable {
  readonly log = vscode.window.createOutputChannel('Languages in Containers', { log: true });
  readonly #tools: ContainerTools;
  readonly #environment: Environment;
  readonly #programs: Programs;
  readonly #commands = new Commands();
  readonly #status = new Map(LANGUAGES.map((language) => [language, new Status(language)]));
  #servers: Server[] = [];
  /** One after the other, so that two files do not start two servers. Resolves with a problem if there is one. */
  #last: Promise<string | undefined> = Promise.resolve(undefined);
  /** Where nothing was found, or a server has failed, and when. */
  readonly #failed = new Map<string, { at: number; why: string }>();
  #others: ReadonlySet<string> = new Set();
  readonly #timers = new Map<Server, ReturnType<typeof setTimeout>>();
  readonly #subscriptions: vscode.Disposable[];

  constructor(tools: ContainerTools, environment: Environment, programs: Programs) {
    [this.#tools, this.#environment, this.#programs] = [tools, environment, programs];
    this.#subscriptions = [
      vscode.window.onDidChangeVisibleTextEditors(() => this.#lookAtEditors()),
      vscode.window.onDidChangeActiveTextEditor(() => this.#lookAtEditors()),
      // The servers hear of it first.
      vscode.workspace.onDidCloseTextDocument((document) => setTimeout(() => this.#servers.forEach((server) => server.remove(document)))),
      vscode.window.tabGroups.onDidChangeTabs(() => this.#lookForUse()),
      vscode.workspace.onDidChangeConfiguration((change) => change.affectsConfiguration('cauldron.languages') && this.restart()),
    ];
    this.#lookAtEditors();
  }

  /** Somebody has installed an extension that knows these languages. It answers for them now, as in any VS Code. */
  stepBack(languages: string[]): void {
    this.#others = new Set(languages);
    for (const language of LANGUAGES) {
      if (!this.#isOurs(language)) for (const server of this.#servers.filter((one) => one.language === language)) this.#end(server);
      this.#status.get(language)!.isElsewhere(!this.#isOurs(language));
    }
    this.#lookAtEditors();
  }

  #isOurs = ({ id }: Language): boolean => !this.#others.has(id);

  dispose(): void {
    for (const one of [...this.#subscriptions, ...this.#servers, ...this.#status.values(), this.log]) one.dispose();
    for (const timer of this.#timers.values()) clearTimeout(timer);
  }

  restart(): void {
    for (const server of [...this.#servers]) this.#end(server);
    this.#failed.clear();
    this.#lookAtEditors();
  }

  /** Gives the document a server. Returns why, if there is none. */
  prepare(document: vscode.TextDocument): Promise<string | undefined> {
    const language = languageOf(document.languageId);
    if (!language || !this.#isOurs(language) || !['file', 'container'].includes(document.uri.scheme)) return Promise.resolve(undefined);
    this.#last = this.#last.then(() => this.#prepare(document, language)).catch((error: Error) => {
      this.log.error(`${language.name}: ${error.message}`);
      return error.message;
    });
    return this.#last;
  }

  #lookAtEditors(): void {
    for (const { document } of vscode.window.visibleTextEditors) if (languageOf(document.languageId)) void this.prepare(document);
  }

  async #prepare(document: vscode.TextDocument, language: Language): Promise<string | undefined> {
    const status = this.#status.get(language)!;
    const has = this.#servers.find((server) => server.has(document));
    // It could have stepped back since somebody asked.
    if (has || document.isClosed || !this.#isOurs(language)) return undefined;
    const container = document.uri.scheme === 'container' ? document.uri.authority : this.#environment.container;
    if (document.uri.scheme === 'container' || !isInside(document.uri.path, this.#environment.folder)) {
      // A package that somebody has come to from their own code.
      const server = this.#servers.findLast((one) => one.language === language && one.place.environment.container === container);
      if (server) await this.#give(document, server);
      return undefined;
    }
    const folder = vscode.Uri.joinPath(document.uri, '..').toString();
    const failed = this.#failed.get(`${language.id} ${folder}`);
    if (failed && Date.now() - failed.at < PATIENCE) return failed.why;
    status.isBusy(true);
    const { version } = document;
    try {
      const place = await findPlace(document.uri.path, language, this.#tools, this.#environment, exists);
      // After a reload, all extensions begin together, and another one can have said in between that it knows the language.
      if (!this.#isOurs(language)) return undefined;
      if (!isPlace(place)) throw new Error(whyNowhere(language, place));
      const server = this.#servers.find((one) => one.language === language && isSame(one.place, place)) ?? this.#start(language, place);
      await this.#give(document, server, place);
      this.#failed.delete(`${language.id} ${folder}`);
      status.isIn(place);
      if (document.version !== version) suggest(document);
      return undefined;
    } catch (error) {
      // Nothing has failed: it was ended while it began.
      if (!this.#isOurs(language)) return undefined;
      const why = (error as Error).message;
      this.#failed.set(`${language.id} ${folder}`, { at: Date.now(), why });
      status.hasFailed(why);
      return why;
    } finally {
      status.isBusy(false);
    }
  }

  #start(language: Language, place: Place): Server {
    const isStrict = vscode.workspace.getConfiguration('cauldron.languages').get<boolean>('checkTypes', false);
    const server = new Server(language, place, this.#programs, this.#commands, isStrict, this.log);
    this.log.info(`${language.name} starts in ${place.name}, for ${place.folder}`);
    this.#servers.push(server);
    server.onEnd = () => {
      this.log.warn(`${language.name} has ended in ${place.name}`);
      this.#end(server);
      // Its container could have been started again. If it ends at once, `#failed` says so, and this does not go on forever.
      setTimeout(() => this.#lookAtEditors(), PATIENCE);
    };
    return server;
  }

  async #give(document: vscode.TextDocument, server: Server, place?: Place): Promise<void> {
    clearTimeout(this.#timers.get(server));
    this.#timers.delete(server);
    try {
      await server.add(document, place?.roots);
    } catch (error) {
      this.#end(server);
      throw error;
    }
  }

  /** A server without a tab ends after a while. VS Code can have a closed file in memory for much longer. */
  #lookForUse(): void {
    const open = vscode.window.tabGroups.all.flatMap(({ tabs }) => tabs.flatMap(({ input }) => addressesIn(input)));
    for (const server of this.#servers) {
      const timer = this.#timers.get(server);
      if (server.hasOneOf(open)) {
        clearTimeout(timer);
        this.#timers.delete(server);
      } else if (!timer) this.#timers.set(server, setTimeout(() => this.#end(server), IDLE));
    }
  }

  #end(server: Server): void {
    clearTimeout(this.#timers.get(server));
    this.#timers.delete(server);
    this.#servers = this.#servers.filter((one) => one !== server);
    server.dispose();
  }
}

function addressesIn(input: unknown): string[] {
  if (input instanceof vscode.TabInputText) return [input.uri.toString()];
  return input instanceof vscode.TabInputTextDiff ? [input.original.toString(), input.modified.toString()] : [];
}

/** Somebody has begun to write before there was a server, and still waits for suggestions. */
function suggest(document: vscode.TextDocument): void {
  const editor = vscode.window.activeTextEditor;
  if (editor?.document !== document || !editor.selection.isEmpty) return;
  const { active } = editor.selection;
  if (/[\w.]$/.test(document.lineAt(active).text.slice(0, active.character))) void vscode.commands.executeCommand('editor.action.triggerSuggest');
}

const exists = (path: string) => vscode.workspace.fs.stat(vscode.Uri.file(path)).then(() => true, () => false) as Promise<boolean>;

const isInside = (path: string, folder: string) => path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`);

const isSame = (one: Place, other: Place) => one.environment.container === other.environment.container && one.folder === other.folder;

function whyNowhere({ name }: Language, { tried, stopped }: Nowhere): string {
  const off = stopped.length ? ` ${stopped.join(' and ')} does not run: it could have it.` : '';
  return `There is no ${name} in ${tried.join(' or ')}.${off || ` Definitions and errors need it.`}`;
}
