// `tasks.json` and `launch.json` can name a command, with any arguments, whose result they need. They come with a
// repository, so they are the text of a stranger, who gets no more than an installed extension without a click. See
// installedExtensions/limits.ts, which runs them, and tests/repository.test.mjs.

import { isOfVSCode } from '../installedExtensions/commands.js';

/** Runs a command for a file: its ID, and the one argument that VS Code gives it. */
export const RUN_FOR_FILE = '_installedExtensions.runForFile';

/** Of VS Code's own, a file only gets what somebody has for a moment before a task or a program starts. */
const USEFUL = new Set([
	'workbench.action.closePanel',
	'workbench.action.files.save',
	'workbench.action.files.saveAll',
	'workbench.action.files.saveFiles',
	'workbench.action.files.saveWithoutFormatting',
	'workbench.action.terminal.clear',
	'workbench.debug.panel.action.clearReplAction',
]);

/** An extension has a command such as `python.interpreterPath` for this. */
export const canBeInFile = (id: string): boolean => USEFUL.has(id) || !isOfVSCode(id);
