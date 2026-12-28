// Which commands an installed extension may run: those of installed extensions always. For all others, see rights.ts.

import { CommandsRegistry, type ICommand } from '../../../platform/commands/common/commands.js';
import { Right, rightOf, rightOfOurs } from './rights.js';
import { isOfCauldron } from './wall.js';

export type { Right };

/**
 * The commands themselves and not their names. Two extensions can have the same name for one, and the last one counts. If
 * it goes away, the name runs the one before it.
 */
const ofInstalled = new WeakSet<ICommand>();
/** Names of VS Code's commands that an installed extension has used for its own. */
const shared = new Set<string>();

/** `register` puts a command of an installed extension there. */
export function addOfInstalled<T>(id: string, register: () => T): T {
	const before = CommandsRegistry.getCommand(id);
	if (before && !ofInstalled.has(before)) {
		shared.add(id);
	}
	const result = register();
	const command = CommandsRegistry.getCommand(id);
	if (command && command !== before) {
		ofInstalled.add(command);
	}
	return result;
}

export function rightFor(id: string): Right {
	if (isOfCauldron(id)) {
		return 'never';
	}
	const command = CommandsRegistry.getCommand(id);
	if (!command) {
		// Its extension has not started yet. Of VS Code's own commands, all are known from the beginning.
		return rightOfOurs(id) ?? 'always';
	}
	return ofInstalled.has(command) ? 'always' : rightOf(id) ?? 'never';
}

/** And of no extension, neither an installed one nor one that comes with Cauldron. */
export function isOfVSCode(id: string): boolean {
	const command = CommandsRegistry.getCommand(id);
	return !!command && !ofInstalled.has(command) && !rightOfOurs(id);
}

/** Whether the same name can run something with another right later. Then it matters what it is when it runs. */
export const canChange = (id: string): boolean => shared.has(id) || (rightOfOurs(id) ?? 'always') !== 'always';
