// The window of Cauldron itself is the place for files that belong to no project window: Cauldron's own ones, and those of
// any volume and container. This says above each of them what is not normal about it, and for Cauldron's own who can read it.

import * as vscode from 'vscode';
import type { AnyPlace, CauldronClient, Logins } from '@cauldron/api-client';
import { messageOf, nameOf, type DockerStore } from '@cauldron/shared';
import { isOwnTerminal } from '../terminals/own.ts';
import { addressIn, HOME, HOME_NAME, HOME_SCHEME, openHome, openWish, placeOf, wishIn } from './folders.ts';
import { showError, showInfo } from './messages.ts';
import { accessBar, listOf, markFor, mountOption, nameIn, quoted, readersOf, wordsAbout, type Readers } from './readers.ts';

/** What the editor shows above a file: see chromeExtension/file-bar.ts there. */
interface FileBar {
  icon: string;
  text: string;
  buttons: { label: string; command: string; args?: unknown[] }[];
}

/** In milliseconds, after the engine has gone. */
const RETRY_AFTER = 1000;
const SCHEMES = new Set([HOME_SCHEME, 'container', 'volume']);
const NOBODY: Pick<Logins, 'logins' | 'lock'> = { logins: [], lock: 'none' };

export interface OwnWindowParts {
  cauldron: CauldronClient;
  store: DockerStore;
  /** What somebody has come here to see, from another window. */
  files: string | undefined;
}

/** What people call it. A volume without a name of its own has a very long one. */
export function nameOfPlace(store: DockerStore, place: AnyPlace): string {
  if ('host' in place) return HOME_NAME;
  if ('volume' in place) return /^[0-9a-f]{64}$/.test(place.volume) ? place.volume.slice(0, 12) : place.volume;
  const container = store.getSnapshot().containers.find(({ Id }) => Id === place.container);
  return container ? nameOf(container) : place.container.slice(0, 12);
}

function addressOf({ input }: vscode.Tab): vscode.Uri | undefined {
  if (input instanceof vscode.TabInputTextDiff) return input.modified;
  const hasAddress = input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom || input instanceof vscode.TabInputNotebook;
  return hasAddress ? input.uri : undefined;
}

export class OwnWindow implements vscode.Disposable, vscode.FileDecorationProvider {
  readonly #cauldron: CauldronClient;
  readonly #store: DockerStore;
  readonly #registrations: vscode.Disposable[];
  readonly #marksChanged = new vscode.EventEmitter<undefined>();
  readonly onDidChangeFileDecorations = this.#marksChanged.event;
  /** Undefined until they are here. */
  #logins: Pick<Logins, 'logins' | 'lock'> | undefined;
  readonly #ending = new AbortController();
  #known = '';
  #shown = '';
  /** Of containers that are gone, too. By ID. */
  readonly #names = new Map<string, string>();
  /** Places that are gone, and whose files have been closed. */
  readonly #closed = new Set<string>();

  constructor({ cauldron, store, files }: OwnWindowParts) {
    this.#cauldron = cauldron;
    this.#store = store;
    const tell = () => this.#tell();
    this.#registrations = [
      vscode.window.registerFileDecorationProvider(this),
      vscode.workspace.onDidOpenTextDocument(tell),
      vscode.workspace.onDidCloseTextDocument(tell),
      vscode.workspace.onDidChangeTextDocument(({ document }) => this.#isGone(document.uri) && tell()),
      vscode.commands.registerCommand('_cauldron.showFiles', (files: unknown) => this.#showFiles(String(files))),
      vscode.commands.registerCommand('cauldron.whoCanSee', (uri?: vscode.Uri | string | null) => this.#sayWhoCanSee(uri ?? this.#openFile())),
      vscode.commands.registerCommand('cauldron.copyMountOption', (uri?: vscode.Uri) => this.#copyMountOption(uri)),
      { dispose: store.subscribe(() => { this.#closeLostFiles(); tell(); }) },
      { dispose: () => this.#ending.abort() },
    ];
    void this.#follow();
    void this.#begin(files);
  }

  dispose(): void {
    for (const registration of this.#registrations) registration.dispose();
    this.#marksChanged.dispose();
  }

  nameOf(place: AnyPlace): string {
    return ('container' in place && this.#names.get(place.container)) || nameOfPlace(this.#store, place);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== HOME_SCHEME || !this.#logins) return undefined;
    const mark = markFor(this.#readersOf(uri));
    return mark && new vscode.FileDecoration(mark.badge, mark.tooltip);
  }

  async #begin(files: string | undefined): Promise<void> {
    try {
      await openHome();
    } catch (error) {
      showError(messageOf(error));
    }
    if (files) await this.#showFiles(files);
  }

  async #showFiles(files: string): Promise<void> {
    const wish = wishIn(files);
    if (!wish) return;
    try {
      // A folder of something that the list does not know yet would close at once.
      await Promise.all([this.#store.refresh('container'), this.#store.refresh('volume')]);
      await openWish(wish, (place) => this.nameOf(place));
    } catch (error) {
      showError(messageOf(error));
    }
  }

  #readersOf(uri: vscode.Uri): Readers {
    return readersOf(uri.path, this.#logins ?? NOBODY, this.#store.getSnapshot().containers);
  }

  /** Somebody allows a file and takes it back in other windows, too. */
  async #follow(): Promise<void> {
    const { signal } = this.#ending;
    while (!signal.aborted) {
      try {
        for await (const logins of await this.#cauldron.logins.follow({ signal })) this.#take(logins);
      } catch {
        // There is another engine soon.
      }
      if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER));
    }
  }

  #take(logins: Pick<Logins, 'logins' | 'lock'>): void {
    this.#logins = logins;
    const files = JSON.stringify([logins.lock, logins.logins.filter(({ kind }) => kind === 'file')]);
    if (files !== this.#known) this.#marksChanged.fire(undefined);
    this.#known = files;
    this.#tell();
  }

  #tell(): void {
    for (const container of this.#store.getSnapshot().containers) this.#names.set(container.Id, nameOf(container));
    const documents = vscode.workspace.textDocuments.filter(({ uri }) => SCHEMES.has(uri.scheme));
    const bars = Object.fromEntries(documents.flatMap((document) => {
      const bar = this.#barFor(document);
      return bar ? [[document.uri.toString(), bar]] : [];
    }));
    const now = JSON.stringify(bars);
    if (now === this.#shown) return;
    this.#shown = now;
    void vscode.commands.executeCommand('_editor.setFileBars', bars);
  }

  get #accessReady(): boolean {
    return !!this.#logins && this.#store.getSnapshot().known.has('container');
  }

  #barFor({ uri, isDirty }: vscode.TextDocument): FileBar | undefined {
    const [place] = placeOf(uri);
    if ('host' in place) {
      if (!this.#logins) return undefined;
      return accessBar(this.#readersOf(uri), uri.toString(), this.#accessReady);
    }
    const name = this.nameOf(place);
    if (this.#isGone(uri)) {
      const what = 'container' in place ? quoted(name) : `The volume ${quoted(name)}`;
      return { icon: 'warning', text: `${what} was removed. This ${isDirty ? 'unsaved ' : ''}text is only here now.`, buttons: [{ label: 'Save As…', command: 'workbench.action.files.saveAs' }] };
    }
    const { containers } = this.#store.getSnapshot();
    if ('container' in place) {
      const container = containers.find(({ Id }) => Id === place.container);
      if (!container || container.State !== 'exited' && container.State !== 'created') return undefined;
      return { icon: 'debug-stop', text: `${quoted(name)} ${container.State === 'created' ? 'has not run yet' : 'is stopped'}`, buttons: [{ label: `Start ${name}`, command: 'cauldron.start', args: [name] }] };
    }
    const writers = containers.filter((container) => container.State === 'running' && !isOwnTerminal(container) && container.Mounts?.some((mount) => mount.Type === 'volume' && mount.Name === place.volume && mount.RW));
    if (writers.length === 0) return undefined;
    const names = writers.map(nameOf);
    const text = `${listOf(names.map(quoted))} can write here too`;
    return { icon: 'debug-start', text, buttons: names.length === 1 ? [{ label: `Restart ${names[0]}`, command: 'cauldron.restart', args: [names[0]] }] : [] };
  }

  /**
   * With their container or volume, as their folder does. What somebody has not saved stays, because it is nowhere else.
   * Each place only once: when undo brings a text back to what was saved, it must not close under the cursor.
   */
  #closeLostFiles(): void {
    const lost = new Map<string, vscode.Tab[]>();
    for (const tab of vscode.window.tabGroups.all.flatMap(({ tabs }) => tabs)) {
      const uri = addressOf(tab);
      if (!uri || !SCHEMES.has(uri.scheme)) continue;
      const place = JSON.stringify(placeOf(uri)[0]);
      if (!this.#isGone(uri)) this.#closed.delete(place);
      else if (!this.#closed.has(place)) lost.set(place, [...(lost.get(place) ?? []), tab]);
    }
    for (const place of lost.keys()) this.#closed.add(place);
    const saved = [...lost.values()].flat().filter(({ isDirty }) => !isDirty);
    if (saved.length > 0) void vscode.window.tabGroups.close(saved, true);
  }

  #isGone(uri: vscode.Uri): boolean {
    if (!SCHEMES.has(uri.scheme)) return false;
    const [place] = placeOf(uri);
    const { known, containers, volumes } = this.#store.getSnapshot();
    if ('container' in place) return known.has('container') && !containers.some(({ Id }) => Id === place.container);
    return 'volume' in place && known.has('volume') && !volumes.some(({ Name }) => Name === place.volume);
  }

  /** From the list of all commands, it is about the file that somebody looks at. */
  #openFile(): vscode.Uri {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return uri?.scheme === HOME_SCHEME ? uri : addressIn({ host: true }, HOME);
  }

  async #sayWhoCanSee(wanted: vscode.Uri | string): Promise<void> {
    const uri = typeof wanted === 'string' ? vscode.Uri.parse(wanted) : wanted;
    if (uri.scheme !== HOME_SCHEME) return;
    const readers = this.#readersOf(uri);
    const { projects } = readers;
    // Enter chooses this, also for somebody who only wanted to look. So it only opens a list.
    const takeBack = 'Revoke…';
    const answer = await vscode.window.showInformationMessage(`File Access — ${readers.name}`, { modal: true, detail: wordsAbout(readers, this.#accessReady) }, ...(projects.length > 0 && !readers.isForAll ? [takeBack] : []));
    if (answer !== takeBack) return;
    const chosen = (await vscode.window.showQuickPick(projects.map((project) => ({ label: project.name, description: project.what, project })), { placeHolder: 'Revoke for' }))?.project;
    if (!chosen) return;
    try {
      await this.#cauldron.logins.forbid(chosen.login, { id: chosen.id, name: chosen.name });
      this.#take(await this.#cauldron.logins.list());
      const having = this.#readersOf(uri).containers.map(({ name }) => quoted(name));
      // A message has room for one line, so what is left to do comes first.
      showInfo(`${having.length > 0 ? `${listOf(having)} can still read this until removed. ` : ''}Revoked ${chosen.what} for ${quoted(chosen.name)}, which may have kept a copy.`);
    } catch (error) {
      showError(`Cannot revoke this: ${messageOf(error)}`);
    }
  }

  async #copyMountOption(uri?: vscode.Uri): Promise<void> {
    if (uri?.scheme !== HOME_SCHEME) return;
    const option = mountOption(nameIn(uri.path));
    await vscode.env.clipboard.writeText(option);
    showInfo(`Copied: ${option}`);
  }
}
