import * as vscode from 'vscode';
import type { CauldronClient, EnvironmentHome } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { mountProblem, type Binding } from '../../../desktop/src/model/environment-home.ts';
import { readHomeChoices } from '../../../desktop/src/views/settings/home-defaults.ts';
import { withoutLinks } from './messages.ts';

interface Item extends vscode.QuickPickItem {
  variable?: string;
  binding?: Binding;
}

interface Choice {
  home: EnvironmentHome;
  edit?: Binding;
}

const edit = { iconPath: new vscode.ThemeIcon('edit'), tooltip: 'Edit mount path' };
const clear = { iconPath: new vscode.ThemeIcon('clear-all'), tooltip: 'Clear All' };
const reset = { iconPath: new vscode.ThemeIcon('discard'), tooltip: 'Restore Defaults' };

export async function customize(cauldron: CauldronClient): Promise<EnvironmentHome | undefined> {
  let choices;
  try {
    choices = await readHomeChoices(cauldron);
  } catch (error) {
    const answer = await vscode.window.showErrorMessage(withoutLinks(messageOf(error)), 'Use None');
    return answer ? { variables: [], bindings: [] } : undefined;
  }
  const { available, defaults } = choices;
  if (!available.variables.length && !available.bindings.length) {
    return await vscode.window.showQuickPick(['None'], { title: 'Customize' }) ? defaults : undefined;
  }
  let home = defaults;
  const bindings = available.bindings.map(row => ({ ...row }));
  for (;;) {
    const result = await pick(available, bindings, home, defaults);
    if (!result) return undefined;
    home = result.home;
    const row = result.edit;
    if (!row) return home;
    const target = await vscode.window.showInputBox({
      title: row.source,
      prompt: 'Mount path',
      value: row.target,
      validateInput: value => mountProblem(value, home.bindings, row.source),
    });
    if (target !== undefined) {
      row.target = target;
      if (!home.bindings.includes(row)) home.bindings.push(row);
    }
  }
}

function pick(available: EnvironmentHome, bindings: Binding[], home: EnvironmentHome, defaults: EnvironmentHome): Promise<Choice | undefined> {
  const { variables } = available;
  const { promise, resolve } = Promise.withResolvers<Choice | undefined>();
  const list = vscode.window.createQuickPick<Item>();
  list.title = 'Customize';
  list.canSelectMany = true;
  list.matchOnDescription = true;
  list.buttons = [reset, clear];
  const show = (selected: EnvironmentHome) => {
    list.items = [
      ...(variables.length ? [{ label: 'Variables', kind: vscode.QuickPickItemKind.Separator }] : []),
      ...variables.map(variable => ({ label: variable, variable })),
      ...(bindings.length ? [{ label: 'Bind mounts', kind: vscode.QuickPickItemKind.Separator }] : []),
      ...bindings.map(binding => ({ label: binding.source, description: binding.target + (binding.readOnly ? ' · Read-only' : ''), binding, buttons: [edit] })),
    ];
    list.selectedItems = list.items.filter(({ variable, binding }) => variable ? selected.variables.includes(variable) : binding && selected.bindings.some(row => row.source === binding.source));
  };
  show(home);
  const choose = (edit?: Binding) => {
    const variables = list.selectedItems.flatMap(item => item.variable ?? []);
    const bindings = list.selectedItems.flatMap(item => item.binding ?? []);
    if (!edit) {
      const problem = bindings.map(row => mountProblem(row.target, bindings, row.source)).find(Boolean);
      if (problem) {
        list.title = problem;
        return;
      }
    }
    resolve({ home: { variables, bindings }, edit });
    list.hide();
  };
  list.onDidChangeSelection(() => { list.title = 'Customize'; });
  list.onDidAccept(() => choose());
  list.onDidTriggerItemButton(({ item }) => choose(item.binding));
  list.onDidTriggerButton(button => {
    if (button === clear) list.selectedItems = [];
    else {
      bindings.forEach((row, i) => { row.target = available.bindings[i]!.target; });
      show(defaults);
    }
  });
  list.onDidHide(() => {
    resolve(undefined);
    list.dispose();
  });
  list.show();
  return promise;
}
