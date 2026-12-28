// VS Code writes into its log when an extension fails, and people see that nothing happens. Here, an extension can fail
// for reasons that it does not have elsewhere, so somebody has to say it.

import { toAction } from '../../../base/common/actions.js';
import { Emitter } from '../../../base/common/event.js';
import type { URI } from '../../../base/common/uri.js';
import { localize } from '../../../nls.js';
import { ICommandService } from '../../../platform/commands/common/commands.js';
import type { ExtensionIdentifier, IExtensionDescription } from '../../../platform/extensions/common/extensions.js';
import type { IInstantiationService, ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
import { INotificationService, Severity } from '../../../platform/notification/common/notification.js';
import { IOutputService } from '../../../workbench/services/output/common/output.js';
import { isInstalled } from './wall.js';

let window: IInstantiationService | undefined;
/** The window that shows what `tellOfError` and `tellOfFile` have to say. */
export const tellIn = (services: IInstantiationService): void => void (window = services);

const told = new Set<string>();

/** A few words for the row of the extension, and a sentence for its page and the notification. */
interface Failure { readonly short: string; readonly message: string }

/** What went wrong since each extension has started, by its name. */
const failures = new Map<string, Map<string, Failure>>();
const changed = new Emitter<void>();
export const onDidChangeFailures = changed.event;

/**
 * The version of each extension that brings parts which cannot run, and what the person has heard about it. The files of
 * a container say it only once, and it is true for as long as the extension has this version.
 */
const MEMORY = 'cauldron.bringsProcessorCode';
function known(): Record<string, Failure & { version: string } | undefined> {
	try {
		return JSON.parse(localStorage.getItem(MEMORY) ?? '{}');
	} catch {
		return {};
	}
}

/** When somebody removes the extension. So whoever installs it again hears it again. */
export function forgetFailuresOf(id: string): void {
	const { [id.toLowerCase()]: old, ...others } = known();
	if (old) {
		localStorage.setItem(MEMORY, JSON.stringify(others));
	}
	forgetLastStartOf(id);
}

/** When it starts again: the last start says nothing about this one. */
export function forgetLastStartOf(id: string): void {
	if (failures.delete(id.toLowerCase())) {
		changed.fire();
	}
}

/** Those of its last start are first: with them, it often does nothing at all. */
export function failuresOf(id: string, version: string): Failure[] {
	const lasting = known()[id.toLowerCase()];
	const recent = [...failures.get(id.toLowerCase())?.values() ?? []];
	return lasting?.version === version && !recent.some(({ message }) => message === lasting.message) ? [...recent, lasting] : recent;
}

/** For the row and the page of the extension, without a notification. */
export function keep(id: ExtensionIdentifier, message: string, short = localize('a part does not work', "Part of it does not work here")): void {
	const name = id.value.toLowerCase();
	failures.set(name, (failures.get(name) ?? new Map()).set(message, { short, message }));
	changed.fire();
}

/** Shows a notification, once for each message, and keeps it for the row and the page. */
export function tell(id: ExtensionIdentifier, message: string, short?: string): void {
	keep(id, message, short);
	if (!told.has(message)) {
		told.add(message);
		window?.invokeFunction(show, id.value, message);
	}
}

function show(accessor: ServicesAccessor, id: string, message: string): void {
	const commands = accessor.get(ICommandService);
	const output = accessor.get(IOutputService);
	// The host for the desktop calls its log like VS Code on a computer, and the one for the web has another name.
	const log = () => ['exthost', 'workerexthost'].find(name => output.getChannelDescriptor(name)) ?? 'rendererLog';
	accessor.get(INotificationService).notify({
		severity: Severity.Error,
		message,
		actions: {
			primary: [
				toAction({ id: 'log', label: localize('show the log', "Show Log"), run: () => output.showChannel(log()) }),
				toAction({ id: 'show', label: localize('show the extension', "Show Extension"), run: () => commands.executeCommand('extension.open', id) }),
			],
		},
	});
}

/** For errors of extensions: only of those that people know nothing about, and can do something with. */
export function tellOfError(extension: IExtensionDescription | undefined, { message }: Error, isStart: boolean): void {
	if (!extension || !isInstalled(extension)) {
		return;
	}
	const name = extension.displayName || extension.name;
	if (isStart) {
		tell(extension.identifier, message, localize('does not start', "Does not start here"));
	} else if (message.includes('is not part of the Node of Cauldron')) {
		// Many extensions have errors that nobody notices, also in any other VS Code. This one is ours: see node/src/bindings/missing.ts.
		tell(extension.identifier, localize('installed one misses something', "Part of '{0}' does not work here: {1}", name, message));
	} else if (message.includes('cannot load code for a processor')) {
		// This comes when the files arrive, right after the installation, and again when the extension loads one.
		const [id, all] = [extension.identifier.value.toLowerCase(), known()];
		if (all[id]?.version !== extension.version) {
			// Extensions often have something else for this case, so nobody knows here whether anything is missing.
			const text = localize('installed one brings processor code', "Parts of '{0}' cannot run in a browser: {1}", name, message.split(':')[0].split(', ').map(path => path.split('/').pop()).join(', '));
			const short = localize('cannot run in a browser', "Parts cannot run in a browser");
			localStorage.setItem(MEMORY, JSON.stringify({ ...all, [id]: { version: extension.version, message: text, short } }));
			tell(extension.identifier, text, short);
		}
	}
}

/** For files that a view of an extension has asked for and not got. Only scripts: without them, a view often stays empty. */
export function tellOfFile(extension: { readonly id: ExtensionIdentifier; readonly location?: URI } | undefined, { path }: URI): void {
	if (extension?.location && isInstalled({ extensionLocation: extension.location }) && /\.[cm]?js$/.test(path)) {
		tell(extension.id, localize('a view misses a script', "A view of '{0}' misses its file {1}, and may stay empty.", extension.id.value, path.split('/').pop()));
	}
}
