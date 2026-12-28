import { RawContextKey, setConstant } from '../../../platform/contextkey/common/contextkey.js';
import { Scanner, TokenType } from '../../../platform/contextkey/common/scanner.js';

// VS Code folds comparisons with constants while parsing, but reads both keys of `in` at run time.
export const InstalledInBrowser = new RawContextKey('cauldron.installedInBrowser', false, true);
setConstant(InstalledInBrowser.key, false);

function onDesktop(condition: string): string {
	if (!condition.includes('isWeb')) {
		return condition;
	}
	// A string on the right of == is a value, even without quotes. Leave it, and patterns, as written.
	let key = true;
	let result = '';
	let start = 0;
	for (const token of new Scanner().reset(condition).scan()) {
		if (key && token.type === TokenType.Str && token.lexeme === 'isWeb') {
			result += condition.slice(start, token.offset) + InstalledInBrowser.key;
			start = token.offset + token.lexeme.length;
		}
		key = token.type === TokenType.And || token.type === TokenType.Or || token.type === TokenType.Neg || token.type === TokenType.LParen;
	}
	return result + condition.slice(start);
}

// Look only at contribution entries. Arguments, launch configurations and snippets can also contain a field called "when".
function entry(point: string, value: unknown): unknown {
	if (!value || typeof value !== 'object' || point === 'configuration' || point === 'configurationDefaults') {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(item => entry(point, item));
	}
	const item: Record<string, unknown> = { ...value };
	for (const [name, field] of Object.entries(item)) {
		if (point === 'views' || point === 'viewsContainers' || point === 'menus'
			|| (point === 'walkthroughs' && name === 'steps') || (point === 'chatParticipants' && name === 'commands')) {
			item[name] = entry('', field);
		} else if ((name === 'when' || name === 'enablement') && typeof field === 'string') {
			item[name] = onDesktop(field);
		}
	}
	return item;
}

/** Conditions that an installed extension puts on its views, commands and other contributions. */
export function asOnDesktop<T extends object>(contributes: T): T {
	return Object.fromEntries(Object.entries(contributes).map(([point, value]) => [point, entry(point, value)])) as T;
}
