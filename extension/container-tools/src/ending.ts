// The question before a container ends, for the side bar and the palette. The pages have the same one below the row: see
// desktop/src/views/containers/ending-question.tsx.

import * as vscode from 'vscode';
import type { CauldronClient, ContainerSummary, DockerClient } from '@cauldron/api-client';
import { answersOf, aroundOf, insideOf, linesOf, losesSomething, NOTHING_UNSAVED, titleOf, type Ending, type Unsaved } from '@cauldron/shared';

/** Whether somebody agrees, or nothing gets lost. */
export async function mayEnd(clients: { docker: DockerClient; cauldron?: CauldronClient }, act: Ending['act'], container: ContainerSummary): Promise<boolean> {
  const around = aroundOf(container);
  const unsavedIn = (save: boolean) => vscode.commands.executeCommand<Unsaved>('_cauldron.unsaved', around.place, save).then((it) => it, () => undefined);
  const [inside, unsaved] = await Promise.all([insideOf(clients, [container.Id]), act === 'restart' || !around.place ? NOTHING_UNSAVED : unsavedIn(false)]);
  if (!unsaved) {
    void vscode.window.showErrorMessage('Cannot check unsaved files.');
    return false;
  }
  const ending: Ending = { act, ...around, inside, unsaved };
  if (!losesSomething(ending)) return true;
  const detail = linesOf(ending).map(({ title, parts }) => `${title}: ${parts.map(({ strong, text }) => [strong, text].filter(Boolean).join(' ')).join(', ')}`);
  const answers = answersOf(ending);
  const chosen = await vscode.window.showWarningMessage(titleOf(ending), { modal: true, detail: detail.join('\n') }, ...answers.map(({ text }) => text));
  const answer = answers.find(({ text }) => text === chosen);
  if (!answer?.saves) return !!answer;
  const left = await unsavedIn(true);
  if (!left || left.windows < unsaved.windows || left.silent) {
    void vscode.window.showErrorMessage('Save not confirmed.');
    return false;
  }
  if (!left.files.length) return true;
  void vscode.window.showErrorMessage('Save failed.');
  return false;
}
