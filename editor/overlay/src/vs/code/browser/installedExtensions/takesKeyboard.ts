// While somebody types, nothing that an installed extension shows takes the keyboard: the next letters belong where the
// person types, and it stays in view. In all other cases it is as in VS Code, so whoever starts something gets into it.

import { ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
import { ViewContainerLocation, IViewDescriptorService } from '../../../workbench/common/views.js';
import { SIDE_GROUP } from '../../../workbench/services/editor/common/editorService.js';
import { IViewsService } from '../../../workbench/services/views/common/viewsService.js';
import { isTyping, typesIn } from '../chromeExtension/typing.js';
import { isOfVSCode } from './commands.js';

type Args = unknown[];
/** Another file in the same group would cover the one in which somebody types, or even get their letters. */
const beside = (column: string) => typesIn('editor') ? { [column]: SIDE_GROUP } : {};
const withOptions = (args: Args, at: number, more: object): Args => Object.assign([...args], { [at]: { ...args[at] as object | undefined, ...more } });
const options = (at: number, column: string) => (args: Args): Args => withOptions(args, at, { preserveFocus: true, ...beside(column) });
const second = ([first]: Args): Args => [first, true];

/** The calls that can take the keyboard, and what they get instead. Without a result, nothing is shown. */
const CALLS: Record<string, (args: Args) => Args | undefined> = {
	'MainThreadTextEditors.$tryShowTextDocument': options(1, 'position'),
	// This one is in view already.
	'MainThreadTextEditors.$tryShowEditor': () => undefined,
	'MainThreadNotebookEditorsShape.$tryShowNotebookDocument': options(2, 'position'),
	'MainThreadWebviewPanels.$createWebviewPanel': options(4, 'viewColumn'),
	'MainThreadWebviewPanels.$reveal': options(1, 'viewColumn'),
	'MainThreadWebviewViews.$show': second,
	'MainThreadTreeViews.$reveal': args => withOptions(args, 2, { focus: false }),
	// These would cover the terminal in which somebody types.
	'MainThreadTerminalService.$show': args => typesIn('panel') ? undefined : second(args),
	'MainThreadOutputService.$reveal': args => typesIn('panel') ? undefined : second(args),
	'MainThreadTerminalService.$createTerminal': args => {
		const { location } = args[1] as { location?: unknown };
		return location && typeof location === 'object' && 'viewColumn' in location ? withOptions(args, 1, { location: { ...location, preserveFocus: true, ...beside('viewColumn') } }) : args;
	},
};

/** The arguments of a call without the wish for the keyboard if somebody types, or nothing if it has to stay away. */
export function withoutKeyboard(call: string, args: Args): Args | undefined {
	return Object.hasOwn(CALLS, call) && isTyping() ? CALLS[call](args) : args;
}

/** Where these commands have the column and the options of an editor, as a pair. */
const OPENS: Record<string, number> = { '_workbench.open': 1, '_workbench.openWith': 2, '_workbench.diff': 3 };

/** The same for a command of VS Code that an extension runs. */
export function commandWithoutKeyboard(id: string, args: Args): Args {
	if (!isTyping()) {
		return args;
	}
	if (Object.hasOwn(OPENS, id)) {
		const [column, more] = args[OPENS[id]] as [number?, object?] | undefined ?? [];
		return Object.assign([...args], { [OPENS[id]]: [typesIn('editor') ? SIDE_GROUP : column, { ...more, preserveFocus: true }] });
	}
	return id.endsWith('.focus') && isOfVSCode(id) ? withOptions(args, 0, { preserveFocus: true }) : args;
}

/** Shows the views of an extension if `id` is the command for that and somebody types. VS Code's own always takes the keyboard. */
export function showsViews(accessor: ServicesAccessor, id: string): boolean {
	if (!id.startsWith('workbench.view.extension.') || !isTyping()) {
		return false;
	}
	const descriptors = accessor.get(IViewDescriptorService);
	const container = descriptors.getViewContainerById(id);
	if (!container) {
		return false;
	}
	if (!typesIn('panel') || descriptors.getViewContainerLocation(container) !== ViewContainerLocation.Panel) {
		void accessor.get(IViewsService).openViewContainer(id, false);
	}
	return true;
}
