// The part of VS Code's API that works without VS Code: its classes, from its own sources. build.ts of the tests
// puts this in the place of `vscode`.

export { URI as Uri } from 'vscode-src/vs/base/common/uri';
export { Emitter as EventEmitter } from 'vscode-src/vs/base/common/event';
export { CancellationTokenSource } from 'vscode-src/vs/base/common/cancellation';
export { CancellationError } from 'vscode-src/vs/base/common/errors';
export { FileType } from 'vscode-src/vs/platform/files/common/files';
export { UIKind } from 'vscode-src/vs/workbench/services/extensions/common/extensionHostProtocol';
export * from 'vscode-src/vs/workbench/api/common/extHostTypes';
export {
  CustomEditorTabInput as TabInputCustom,
  NotebookDiffEditorTabInput as TabInputNotebookDiff,
  NotebookEditorTabInput as TabInputNotebook,
  TextDiffTabInput as TabInputTextDiff,
  TextMergeTabInput as TabInputTextMerge,
  TextMultiDiffTabInput as TabInputTextMultiDiff,
  TextTabInput as TabInputText,
} from 'vscode-src/vs/workbench/api/common/extHostTypes';

import manifest from 'vscode-git-manifest';

const nothing = () => {};
const noEvent = () => ({ dispose: nothing });
const noAnswer = async () => undefined;

export enum LogLevel { Off, Trace, Debug, Info, Warning, Error }
export enum EditSessionIdentityMatch { Complete = 100, Partial = 50, None = 0 }

const channel = { logLevel: 1, onDidChangeLogLevel: noEvent, trace: nothing, debug: nothing, info: nothing, warn: nothing, error: nothing, append: nothing, appendLine: nothing, show: nothing, dispose: nothing };
/** The defaults from the extension's package.json. */
const settings: Record<string, { default?: unknown }> = manifest.contributes.configuration.properties;

export const l10n = { t: (message: string, ...values: unknown[]) => message.replace(/\{(\d+)\}/g, (_, at) => String(values[Number(at)])) };
export const window = {
  createOutputChannel: () => channel,
  onDidChangeActiveTextEditor: noEvent,
  onDidChangeWindowState: noEvent,
  registerFileDecorationProvider: noEvent,
  showErrorMessage: noAnswer,
  showInformationMessage: noAnswer,
  showOpenDialog: noAnswer,
  showQuickPick: noAnswer,
  showWarningMessage: noAnswer,
  state: { focused: true },
  tabGroups: { all: [] },
  withProgress: (_options: unknown, work: (progress: unknown, token: unknown) => unknown) => work({ report: nothing }, { onCancellationRequested: noEvent }),
};
export const workspace = {
  getConfiguration: (section = '') => ({ get: (name: string, otherwise?: unknown) => settings[`${section}.${name}`]?.default ?? otherwise, inspect: nothing }),
  onDidChangeConfiguration: noEvent,
  onDidChangeWorkspaceFolders: noEvent,
  onDidSaveTextDocument: noEvent,
  workspaceFolders: [],
  textDocuments: [],
  isTrusted: true,
};
export const commands = { executeCommand: noAnswer, registerCommand: noEvent };
export const extensions = { getExtension: nothing };
export const env = { appName: 'Cauldron' };
export const authentication = {};
export const languages = {};
export const scm = {};
export const tasks = {};
export const version = '1.151.1';
