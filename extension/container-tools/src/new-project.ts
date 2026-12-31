// A new project: empty, or from the address of a repository.

import * as vscode from 'vscode';
import { openedIn, type CauldronClient, type CreateEnvironmentOptions, type EnvironmentTemplate } from '@cauldron/api-client';
import { fromTemplate, messageOf, nameFrom, readWish, templateOffers, type Suggestion } from '@cauldron/shared';
import { readHomeDefaults } from '../../../desktop/src/views/settings/home-defaults.ts';
import { customize } from './customize.ts';
import { showError } from './messages.ts';

type Wanted = Pick<CreateEnvironmentOptions, 'from' | 'name' | 'filesOnly' | 'home'>;

/** Asks what it should be unless a source is given, and leads this window to the project. The window changes when there are files. */
export async function newProject(cauldron: CauldronClient, source?: Wanted): Promise<void> {
  const wanted = source ?? await ask(cauldron);
  if (!wanted) return;
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Create Environment', cancellable: true }, async (progress, token) => {
    const stopped = new AbortController();
    token.onCancellationRequested(() => stopped.abort());
    let project: string | undefined;
    try {
      const { signal } = stopped;
      const home = wanted.home ?? await readHomeDefaults(cauldron, undefined, signal);
      signal.throwIfAborted();
      await openedIn(await cauldron.environments.create({ ...wanted, home, signal }), (event) => {
        if (event.type === 'operation') void vscode.commands.executeCommand('_cauldron.go', { environment: (project = event.project) });
        else if (event.type === 'step') progress.report({ message: event.text });
      });
    } catch (error) {
      if (!stopped.signal.aborted) showError(messageOf(error));
      // The operation goes on without this window. Whoever stops it does not want to have it.
      else if (project) await cauldron.environments.rm(project, { volumes: true }).then((events) => events.cancel(), () => {});
    }
  });
}

interface Item extends vscode.QuickPickItem {
  suggestion: Suggestion;
}

/** The same as the field in the first view, but only for what is new. */
async function ask(cauldron: CauldronClient): Promise<Wanted | undefined> {
  // An engine without them still clones.
  const [templates, network] = await Promise.all([
    cauldron.environments.templates().catch(() => []),
    cauldron.network.inspect().catch(() => undefined),
  ]);
  const picked = await pick(templateOffers(templates, network?.canPull));
  if (picked?.suggestion.wish.does !== 'create') return undefined;
  const { from, runs, name = 'template' in from ? await askForName(from.template) : undefined } = picked.suggestion.wish;
  if ('template' in from && !name) return undefined;
  const home = picked.custom ? await customize(cauldron) : undefined;
  if (picked.custom && !home) return undefined;
  return { from, home, ...(name && { name }), ...(!runs && { filesOnly: true }) };
}

interface Picked {
  suggestion: Suggestion;
  custom: boolean;
}

function pick(templates: EnvironmentTemplate[]): Promise<Picked | undefined> {
  const { promise, resolve } = Promise.withResolvers<Picked | undefined>();
  const settings = { iconPath: new vscode.ThemeIcon('settings-gear'), tooltip: 'Customize…' };
  const list = vscode.window.createQuickPick<Item>();
  list.title = 'Create Environment';
  list.placeholder = 'Name, Git address or image';
  const show = (text: string) => {
    const { suggestions } = text.trim() ? readWish(text, { projects: [], templates, images: [] }) : { suggestions: templates.map(fromTemplate) };
    list.items = suggestions
      .filter(({ wish }) => wish.does === 'create')
      .map((suggestion) => ({ label: suggestion.title, description: suggestion.about, iconPath: new vscode.ThemeIcon(suggestion.icon), alwaysShow: true, buttons: [settings], suggestion }));
  };
  show('');
  list.onDidChangeValue(show);
  const choose = (item: Item | undefined, custom: boolean) => {
    if (!item) return;
    resolve({ suggestion: item.suggestion, custom });
    list.hide();
  };
  list.onDidAccept(() => choose(list.selectedItems[0], false));
  list.onDidTriggerItemButton(({ item }) => choose(item, true));
  list.onDidHide(() => {
    resolve(undefined);
    list.dispose();
  });
  list.show();
  return promise;
}

/** With `taken`, somebody can only choose another name. Without it, the engine finds a free one. */
export const askForName = async (suggested: string, { title = 'Create Environment', prompt = 'Name', taken = [] as string[] } = {}): Promise<string | undefined> => {
  const name = await vscode.window.showInputBox({
    title,
    prompt,
    placeHolder: 'reading-list',
    value: suggested,
    validateInput: (value) => {
      const name = nameFrom(value);
      if (name.length < 2) return 'At least two letters or digits.';
      if (taken.includes(name) && name !== suggested) return `${name} already exists.`;
      return name === value ? undefined : { message: `Becomes ${name}`, severity: vscode.InputBoxValidationSeverity.Info };
    },
  });
  return name && nameFrom(name);
};
