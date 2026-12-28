// Which debuggers somebody has installed. Cauldron brings some of its own, and VS Code takes neither when two extensions
// answer for the same type. So ours leaves the type to the installed one, and takes it back when that is gone. The
// installed ones also help when somebody clicks next to a line of a program that runs already. See extension/debugging.

import { distinct } from '../../../base/common/arrays.js';
import { disposableTimeout } from '../../../base/common/async.js';
import { Disposable, DisposableStore } from '../../../base/common/lifecycle.js';
import { localize } from '../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../platform/commands/common/commands.js';
import type { IExtensionDescription } from '../../../platform/extensions/common/extensions.js';
import { IProgressService, ProgressLocation } from '../../../platform/progress/common/progress.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { ExtensionState, IExtension, IExtensionsWorkbenchService } from '../../../workbench/contrib/extensions/common/extensions.js';
import { IExtensionService } from '../../../workbench/services/extensions/common/extensions.js';
import { isInstalled } from '../installedExtensions/wall.js';

type Value = string | number | boolean;
interface InstalledDebugger {
	type: string;
	languages: string[];
	attach?: { id: string; config: Record<string, Value> };
}

type Data = Record<string, unknown>;
const isData = (value: unknown): value is Data => typeof value === 'object' && value !== null && !Array.isArray(value);
const listOf = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

/** What debuggers call the number of a process that they can get into. */
const IDS = ['processId', 'pid'];
/** These start other programs, or belong to whoever starts the session. */
const NOT_THESE = ['type', 'request', 'name', 'preLaunchTask', 'postDebugTask', ...IDS];
/** A snippet can leave a gap for the person, or ask with a command. There is nobody to ask here. */
const isPlain = (value: unknown): value is Value => typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && !value.includes('$'));

/** How this debugger gets into a program that runs, by what its package.json says. Its own example knows what else it needs. */
function attachOf({ configurationAttributes, configurationSnippets }: Data): InstalledDebugger['attach'] {
	const attach = isData(configurationAttributes) && isData(configurationAttributes.attach) ? configurationAttributes.attach.properties : undefined;
	const id = isData(attach) ? IDS.find(name => Object.hasOwn(attach, name)) : undefined;
	if (!id) {
		return undefined;
	}
	const examples = listOf(configurationSnippets).flatMap(snippet => isData(snippet) && isData(snippet.body) ? [snippet.body] : []);
	const example = examples.find(body => body.request === 'attach' && Object.hasOwn(body, id)) ?? {};
	return { id, config: Object.fromEntries(Object.entries(example).filter((one): one is [string, Value] => !NOT_THESE.includes(one[0]) && isPlain(one[1]))) };
}

function debuggersOf(extension: IExtensionDescription): InstalledDebugger[] {
	return listOf(isInstalled(extension) ? extension.contributes?.debuggers : undefined).flatMap(one => {
		if (!isData(one) || typeof one.type !== 'string') {
			return [];
		}
		return [{ type: one.type, languages: listOf(one.languages).filter(language => typeof language === 'string'), attach: attachOf(one) }];
	});
}

let isWatching = false;

/** Whoever asks also hears of changes, through the command `cauldron.debugging.others`. */
CommandsRegistry.registerCommand('_cauldron.debuggersOfInstalled', async accessor => {
	const [service, commands] = [accessor.get(IExtensionService), accessor.get(ICommandService)];
	const all = () => service.extensions.flatMap(debuggersOf);
	await service.whenInstalledExtensionsRegistered();
	let known = all();
	if (!isWatching) {
		isWatching = true;
		service.onDidChangeExtensions(() => {
			const now = all();
			if (JSON.stringify(now) !== JSON.stringify(known)) {
				known = now;
				void commands.executeCommand('cauldron.debugging.others', now).catch(() => { });
			}
		});
	}
	return known;
});

/** VS Code only has a list of these from the moment when their package.json is here. */
const installing = new Set<IExtension>();
function coming(): IExtension[] {
	for (const extension of installing) {
		if (extension.state !== ExtensionState.Installing) {
			installing.delete(extension);
		}
	}
	// The button of the page and the installation itself have an object each for the same one.
	return distinct([...installing], ({ identifier }) => identifier.id.toLowerCase());
}

class Installing extends Disposable {

	static readonly ID = 'chromeExtension.installing';

	constructor(@IExtensionsWorkbenchService extensions: IExtensionsWorkbenchService) {
		super();
		this._register(extensions.onChange(extension => {
			if (extension?.state === ExtensionState.Installing) {
				installing.add(extension);
			}
		}));
	}
}
registerWorkbenchContribution2(Installing.ID, Installing, WorkbenchPhase.AfterRestored);

/** In milliseconds. An extension that is installed can still need a restart before it does anything. */
const REGISTERING = 10_000;

/** For an F5 that nobody can answer yet. Returns false if somebody does not want to wait for the extensions that are being installed. */
CommandsRegistry.registerCommand('_cauldron.whenInstalled', async accessor => {
	const [extensions, service, progress] = [accessor.get(IExtensionsWorkbenchService), accessor.get(IExtensionService), accessor.get(IProgressService)];
	const first = coming();
	if (!first.length) {
		return true;
	}
	const wanted = new Set<string>();
	const isRegistered = (id: string) => service.extensions.some(({ identifier }) => identifier.value.toLowerCase() === id);
	const hasFailed = (id: string) => !extensions.local.some(({ identifier }) => identifier.id.toLowerCase() === id);
	const store = new DisposableStore();
	try {
		return await new Promise<boolean>(done => {
			const look = () => {
				const now = coming();
				now.forEach(({ identifier }) => wanted.add(identifier.id.toLowerCase()));
				if (now.length) {
					return;
				}
				if ([...wanted].every(id => isRegistered(id) || hasFailed(id))) {
					done(true);
				} else {
					store.add(disposableTimeout(() => done(true), REGISTERING));
				}
			};
			store.add(extensions.onChange(look));
			store.add(service.onDidChangeExtensions(look));
			void progress.withProgress({
				location: ProgressLocation.Notification,
				title: first.length === 1 ? localize('is being installed', "{0} is being installed. Debugging starts after that.", first[0].displayName) : localize('are being installed', "{0} extensions are being installed. Debugging starts after that.", first.length),
				cancellable: true,
			}, () => new Promise<void>(end => store.add({ dispose: end })), () => done(false));
			look();
		});
	} finally {
		store.dispose();
	}
});
