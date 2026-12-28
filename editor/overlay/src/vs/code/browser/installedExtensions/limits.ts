// The wall around the extensions from the store. They run in a worker of their own, and this stands between that worker
// and the main side of VS Code. Who asks is known from the connection. What a message says about that does not count.
//
// Three things can leave the worker, and each has its check here: calls (calls.ts), what is in their arguments (addresses
// of files, commands behind buttons and links), and the answers to what VS Code asks. The other way, the worker only
// hears of files and terminals of the project.

import { URI, UriComponents } from '../../../base/common/uri.js';
import { MenuRegistry } from '../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommand, ICommandService } from '../../../platform/commands/common/commands.js';
import { ExtensionIdentifier } from '../../../platform/extensions/common/extensions.js';
import { IInstantiationService, ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
import { localize } from '../../../nls.js';
import { INotificationService } from '../../../platform/notification/common/notification.js';
import { Proxied, ProxyIdentifier, SerializableObjectWithBuffers } from '../../../workbench/services/extensions/common/proxyIdentifier.js';
import { canBeInFile, RUN_FOR_FILE } from '../chromeExtension/commands-of-files.js';
import { followCommand } from '../chromeExtension/typing.js';
import { CALLS } from './calls.js';
import { addOfInstalled, canChange, rightFor } from './commands.js';
import { Members, Reach, Refused, nameFrom } from './reach.js';
import { keysApply, whenKeyApplies } from './keyboard.js';
import { hearsAbout, languagesOfInstalled, onLanguagesOfInstalled } from './languages.js';
import { tellIn } from './failures.js';
import { showPicturesOf } from './pictures.js';
import { commandWithoutKeyboard, showsViews, withoutKeyboard } from './takesKeyboard.js';
import { ASK, ASK_FOR_PAGE, Asked, BUILT_IN_FOLDER, checkedCommands, setWallMaker, Wall } from './wall.js';

type Data = Record<string, unknown>;

/** What comes as a message is made of these. Everything else is a buffer, or belongs to VS Code and leads into all of it. */
function isPlain(value: unknown): value is Data {
	if (!value || typeof value !== 'object') {
		return false;
	}
	const kind = Object.getPrototypeOf(value);
	return kind === Object.prototype || kind === null || Array.isArray(value) || value instanceof Map || value instanceof SerializableObjectWithBuffers || URI.isUri(value);
}
/** Also without a path: VS Code makes the root of it. */
const isAddress = (value: Data): boolean => typeof value.scheme === 'string';
/** Which files a feature is for. That says something about an address, and is none. */
const isFilter = (value: Data): boolean => Object.keys(value).every(key => /^(language|scheme|pattern|notebookType|exclusive|isBuiltin|hasAccessToAllModels|\$serialized)$/.test(key));
const WITH_FILTERS = new Set(['MainThreadLanguageFeatures', 'MainThreadLanguages', 'MainThreadQuickDiff']);

function* parts(value: unknown, seen = new Set<unknown>()): Iterable<Data> {
	if (!isPlain(value) || seen.has(value)) {
		return;
	}
	seen.add(value);
	yield value;
	if (value instanceof Map) {
		for (const one of value.values()) {
			yield* parts(one, seen);
		}
	} else if (!isAddress(value)) {
		for (const one of Object.values(value)) {
			yield* parts(one, seen);
		}
	}
}

const isAboutTerminal = (sid: string, id: unknown): id is number => (sid === 'ExtHostTerminalService' || sid === 'ExtHostTerminalShellIntegration') && typeof id === 'number';

/** A command's arguments come as they are, or in a box with their buffers. */
const listOf = (args: unknown): unknown[] => args instanceof SerializableObjectWithBuffers ? args.value as unknown[] : args as unknown[] ?? [];
/** What these do depends on their arguments, so somebody has to look at them. */
const NEEDS_A_LOOK = /^(runCommands|_?setContext|workbench\.extensions\.installExtension)$/;
const isFree = (id: string): boolean => rightFor(id) === 'always' && !canChange(id) && !NEEDS_A_LOOK.test(id);

/** Changes what an extension wants VS Code to show, so that nothing in it runs more than the extension itself could. */
export function disarm(data: unknown, extension?: string): void {
	const seen = new Set<unknown>();
	const asked = (id: string, args: unknown[]): [Asked] => [[id, args, extension]];
	for (const part of parts(data, seen)) {
		if (part.isTrusted) {
			// VS Code checks a click on a link in it, see `ofLink`. An extension can also have named those that may run at all.
			const { enabledCommands } = part.isTrusted as { enabledCommands?: readonly unknown[] };
			part.isTrusted = { enabledCommands: checkedCommands(Array.isArray(enabledCommands) ? enabledCommands : undefined, extension) };
			// The addresses of its links. They have to stay those that the extension has named.
			Object.values(part.uris ?? {}).forEach(one => seen.add(one));
		}
		if (part.scheme === 'command' && typeof part.path === 'string' && !isFree(part.path)) {
			part.query = JSON.stringify(asked(part.path, parsed(part.query)));
			part.path = ASK;
		}
		if (typeof part.id === 'string' && !isFree(part.id)) {
			part.arguments = asked(part.id, Array.isArray(part.arguments) ? part.arguments : []);
			part.id = ASK;
		}
	}
}

function parsed(query: unknown): unknown[] {
	try {
		const args = JSON.parse(decodeURIComponent(String(query)));
		return Array.isArray(args) ? args : [args];
	} catch {
		return [];
	}
}

const said = new Set<string>();
/** Many extensions say nothing about it, and then nobody would know why something is missing. */
function say(what: string): void {
	if (!said.has(what) && said.size < 500) {
		said.add(what);
		console.warn(what);
	}
}

/** The wall of one connection. */
export class Limits implements Wall {

	/** What a command did before an extension took it over, as extensions for Vim do with typing. */
	private readonly replaced = new Map<string, ICommand | undefined>();

	/** Editors with a file of another project. The host does not know them, so it must not hear that they change. */
	private readonly hidden = new Set<string>();

	/** Whose hover, completion and so on has which number. */
	private readonly owners = new Map<number, string>();

	constructor(private readonly reach: Reach, private readonly members: Members, private readonly instantiationService: IInstantiationService) { }

	/** The side of VS Code that answers. Its other methods and fields do not exist for the worker. */
	answers<T extends object>({ sid }: ProxyIdentifier<unknown>, actor: T): T {
		const rules = CALLS[sid] ?? {};
		return new Proxy(Object.create(null), {
			get: (_, name) => {
				if (typeof name !== 'string' || !name.startsWith('$')) {
					return undefined;
				}
				return (...args: unknown[]) => {
					try {
						return this.call(sid, name, Object.hasOwn(rules, name) ? rules[name] : 'refuse', actor, args);
					} catch (error) {
						if (error instanceof Refused) {
							say(`Refused: ${this.nameOf(args)}: ${sid}.${name}: ${error.message}`);
						}
						throw error;
					}
				};
			}
		}) as T;
	}

	/** Which extension it is, if the call says so. Only for the log: a call could say anything. */
	private nameOf(args: unknown[]): string {
		return this.ownerOf(args) ?? `one of ${this.members.all().join(', ')}`;
	}

	private ownerOf(args: unknown[]): string | undefined {
		for (const arg of args) {
			const { value, id, extensionId } = (arg ?? {}) as { value?: unknown; id?: { value?: unknown }; extensionId?: { value?: unknown } };
			const name = [arg, value, id?.value, extensionId?.value].find(one => typeof one === 'string' && this.members.has(one));
			if (name) {
				return name as string;
			}
		}
		const all = this.members.all();
		return all.length === 1 ? all[0] : undefined;
	}

	private call(sid: string, name: string, rule: typeof CALLS[string][string], actor: object, args: unknown[]): unknown {
		if (rule === 'ignore') {
			return undefined;
		}
		if (rule === 'refuse' && /^\$(un)?register/.test(name)) {
			// Nobody will ask what it offers, and that is all. An error here ends the start of many extensions, although
			// they work without it: for VS Code's API, this cannot fail.
			say(`Not registered: ${this.nameOf(args)}: ${sid}.${name}`);
			return undefined;
		}
		if (rule === 'refuse') {
			throw new Refused(`An installed extension cannot use ${sid}.${name}`);
		}
		for (const part of parts(args)) {
			if (!isAddress(part) || (WITH_FILTERS.has(sid) && isFilter(part))) {
				continue;
			}
			if (part.scheme !== 'command') {
				this.reach.address(part as unknown as UriComponents);
			} else if (sid === 'MainThreadCommands' || sid === 'MainThreadWindow') {
				this.reach.command(part.path, parsed(part.query));
			}
		}
		if (typeof rule === 'function') {
			const answer = rule(this.reach, ...args);
			if (answer === 'ignore') {
				return undefined;
			}
			if (answer instanceof Promise) {
				return answer;
			}
			args = Array.isArray(answer) ? answer : args;
		} else if (typeof rule === 'object') {
			return this.call(sid, rule.instead, 'allow', actor, rule.args(...args));
		}
		if (sid === 'MainThreadCommands' && name === '$registerCommand') {
			this.replaced.set(args[0] as string, CommandsRegistry.getCommand(args[0] as string));
			return addOfInstalled(args[0] as string, () => (actor as Record<string, (...args: unknown[]) => unknown>)[name].apply(actor, args));
		}
		if (sid === 'MainThreadLanguageFeatures') {
			if (name === '$isFrom') {
				this.owners.set(args[0] as number, args[1] as string);
				return undefined;
			}
			hearsAbout(name, args);
		}
		// Here, a command is what the extension asks for, and it has just been checked. Elsewhere it is behind a button.
		if (sid !== 'MainThreadCommands') {
			disarm(args, this.ownerOf(args));
		} else if (name === '$executeCommand') {
			const id = args[0] as string;
			const list = commandWithoutKeyboard(id, listOf(args[1]));
			if (rightFor(id) !== 'always' || canChange(id)) {
				return this.reach.run(id, list);
			}
			if (this.instantiationService.invokeFunction(showsViews, id)) {
				return Promise.resolve(undefined);
			}
			args = [id, list, ...args.slice(2)];
		}
		const quiet = withoutKeyboard(`${sid}.${name}`, args);
		return quiet && (actor as Record<string, (...args: unknown[]) => unknown>)[name].apply(actor, quiet);
	}

	/** The side of the worker. It gets no news of other projects, and what it answers is checked like what it asks. */
	asks<T>({ sid }: ProxyIdentifier<T>, proxy: Proxied<T>): Proxied<T> {
		if (sid === 'ExtHostExtensionService' || sid === 'ExtHostLogLevelServiceShape' || sid === 'ExtHostConfiguration') {
			return proxy;
		}
		return new Proxy(proxy as object, {
			get: (target, name) => {
				const method = (target as Record<PropertyKey, unknown>)[name];
				if (typeof name !== 'string' || !name.startsWith('$') || typeof method !== 'function') {
					return method;
				}
				return (...args: unknown[]) => {
					const before = name === '$executeContributedCommand' ? this.replaced.get(args[0] as string) : undefined;
					if (before && this.reach.isElsewhere) {
						return Promise.resolve(this.instantiationService.invokeFunction(before.handler, ...args.slice(1)));
					}
					const tell = (args: unknown[]): unknown => {
						const news = this.news(sid, name, args);
						if (!news) {
							// These two come in each window, for the files that VS Code keeps itself and for its agents.
							if (sid !== 'ExtHostMcp' && name !== '$onFileEvent') {
								say(`Installed extensions do not hear this, since it is not about their project: ${sid}.${name}`);
							}
							return Promise.resolve(undefined);
						}
						const answer = (method as (...args: unknown[]) => unknown).apply(target, news);
						if (name === '$executeContributedCommand') {
							followCommand(answer);
						}
						return typeof (answer as Promise<unknown> | undefined)?.then === 'function' ? (answer as Promise<unknown>).then(value => this.checked(value, sid === 'ExtHostLanguageFeatures' ? this.owners.get(news[0] as number) : undefined)) : answer;
					};
					const [id] = args;
					if (!isAboutTerminal(sid, id) || !this.reach.isUndecided(id)) {
						return tell(args);
					}
					if (name === '$acceptActiveTerminalChanged') {
						this.reach.whenDecided(id, () => tell([this.reach.activeTerminal]));
						return tell(args);
					}
					return new Promise(resolve => this.reach.whenDecided(id, () => resolve(tell(args))));
				};
			}
		}) as Proxied<T>;
	}

	/** An edit for a file of another project would come true with a click of the person. */
	private checked(answer: unknown, extension = this.ownerOf([])): unknown {
		for (const part of parts(answer)) {
			if (isAddress(part) && part.scheme !== 'command') {
				this.reach.address(part as unknown as UriComponents);
			}
		}
		disarm(answer, extension);
		return answer;
	}

	private readonly has = (address: unknown): boolean => !address || this.reach.hasAddress(address as UriComponents);

	/** The arguments without what is not in the project, or nothing if the whole message is about something else. */
	private news(sid: string, name: string, args: unknown[]): unknown[] | undefined {
		if (sid === 'ExtHostMcp' && name === '$onDidChangeMcpServerDefinitions') {
			return undefined;
		}
		if (sid === 'ExtHostTerminalService' && name === '$acceptActiveTerminalChanged') {
			return [typeof args[0] === 'number' && this.reach.isHere(args[0]) ? args[0] : null];
		}
		if (isAboutTerminal(sid, args[0])) {
			// It is gone already when its end is told, and the host does not know the others.
			return /Closed$|^\$closeTerminal$/.test(name) || this.reach.isHere(args[0] as number) ? args : undefined;
		}
		if (name === '$acceptDocumentsAndEditorsDelta') {
			return [this.delta(args[0] as Data)];
		}
		if (sid === 'ExtHostEditors' || sid === 'ExtHostNotebookEditors') {
			const [first] = args;
			if (typeof first !== 'string') {
				return [without(first as Data, this.hidden)];
			}
			return this.hidden.has(first) ? undefined : args;
		}
		if (sid === 'ExtHostFileSystemInfo') {
			return args;
		}
		if (sid === 'ExtHostWorkspace' && isPlain(args[0]) && 'folders' in args[0]) {
			// Cauldron's own window is a workspace with a file of its own.
			const { configuration, folders, ...rest } = args[0];
			return [{ ...rest, folders: (folders as { uri: unknown }[]).filter(({ uri }) => this.has(uri)), configuration: this.has(configuration) ? configuration : undefined }, ...args.slice(1)];
		}
		if (sid === 'ExtHostEditorTabs') {
			return JSON.parse(JSON.stringify(args), (_, value) => value?.input && typeof value.label === 'string' && [...parts(value.input)].some(part => isAddress(part) && !this.has(part)) ? { ...value, label: '', input: { kind: 0 } } : value);
		}
		if (name === '$onFileEvent') {
			const { created, changed, deleted, ...rest } = args[0] as Record<string, unknown[]>;
			const [some, others, gone] = [created, changed, deleted].map(all => all?.filter(this.has));
			return some?.length || others?.length || gone?.length ? [{ ...rest, created: some, changed: others, deleted: gone }] : undefined;
		}
		if (sid === 'ExtHostSecretState' && !this.reach.isMember((args[0] as Data | undefined)?.extensionId)) {
			return undefined;
		}
		const isForeign = (data: unknown) => [...parts(data)].some(part => isAddress(part) && !this.has(part));
		// VS Code asks for many files at once, such as for the colors in the Explorer.
		const known = args.map(arg => Array.isArray(arg) ? arg.filter(one => !isForeign(one)) : arg);
		return known.some(isForeign) ? undefined : known;
	}

	private delta({ addedDocuments, removedDocuments, addedEditors, removedEditors, newActiveEditor, ...rest }: Data): Data {
		const editors = (addedEditors as { id: string; documentUri?: unknown; notebookUri?: unknown }[] | undefined)?.filter(({ id, documentUri, notebookUri }) => {
			const isThere = this.has(documentUri ?? notebookUri);
			if (!isThere) {
				this.hidden.add(id);
				say(`Installed extensions do not see this editor, since its file is not in their project: ${URI.revive((documentUri ?? notebookUri) as UriComponents).toString()}`);
			}
			return isThere;
		});
		return {
			...rest,
			addedDocuments: (addedDocuments as { uri: unknown }[] | undefined)?.filter(({ uri }) => this.has(uri)),
			removedDocuments: (removedDocuments as unknown[] | undefined)?.filter(this.has),
			addedEditors: editors,
			removedEditors: (removedEditors as string[] | undefined)?.filter(id => !this.hidden.delete(id)),
			newActiveEditor: this.hidden.has(newActiveEditor as string) ? null : newActiveEditor,
			...('visibleEditors' in rest && { visibleEditors: (rest.visibleEditors as string[] | undefined)?.filter(id => !this.hidden.has(id)) }),
		};
	}
}

const without = (data: Data, keys: ReadonlySet<string>): Data => Object.fromEntries(Object.entries(data).filter(([key]) => !keys.has(key)));

/** For our own language support, which may be there earlier or later than the extension. */
CommandsRegistry.registerCommand('_cauldron.languagesOfInstalled', accessor => {
	const commands = accessor.get(ICommandService);
	onLanguagesOfInstalled(languages => void commands.executeCommand('cauldron.languages.others', languages).catch(() => { }));
	return languagesOfInstalled();
});

/** There is one such host in a window. Its buttons outlive it when it starts again. */
let last: { reach: Reach; members: Members } | undefined;

/** Says it to the person if it may not run. */
function runChecked(accessor: ServicesAccessor, [id, args, extension]: Asked, byPerson: boolean): unknown {
	try {
		if (last) {
			return last.reach.run(id, args, byPerson);
		}
		// Without installed extensions, only a link in a text comes here.
		if (typeof id !== 'string' || !Array.isArray(args) || NEEDS_A_LOOK.test(id) || !['always', 'person'].includes(rightFor(id))) {
			throw new Refused(`A link cannot run the command ${id}`);
		}
		return accessor.get(ICommandService).executeCommand(id, ...args);
	} catch (error) {
		const name = typeof extension === 'string' && last?.members.has(extension) && last.members.nameOf(extension);
		accessor.get(INotificationService).warn(name ? error.message.replace(/^An installed extension\b/, name) : error.message);
		return undefined;
	}
}

CommandsRegistry.registerCommand(ASK, (accessor, asked: Asked) => runChecked(accessor, asked, true));
CommandsRegistry.registerCommand(ASK_FOR_PAGE, (accessor, asked: Asked) => runChecked(accessor, asked, false));

/** Files of a repository can name commands in a window without any installed extension. */
const NOBODY: Members = { has: () => false, all: () => [], nameOf: id => id, builtIns: () => [] };
let reachOfNobody: Reach | undefined;

CommandsRegistry.registerCommand(RUN_FOR_FILE, (accessor, id: string, argument?: unknown) => {
	const reach = last?.reach ?? (reachOfNobody ??= accessor.get(IInstantiationService).createInstance(Reach, NOBODY));
	try {
		if (canBeInFile(id)) {
			return reach.run(id, argument === undefined ? [] : [argument]);
		}
	} catch (error) {
		if (!(error instanceof Refused)) {
			throw error;
		}
	}
	throw new Refused(localize('refused for a file', "A task or a launch configuration cannot run the command '{0}' in Cauldron.", id));
});

/** A menu cannot give its command an argument. So each one that has to be checked gets a command of its own that asks. */
function askingFor(id: string, extension: string): string {
	const name = `${ASK}.${extension}.${id}`;
	if (!CommandsRegistry.getCommand(name)) {
		CommandsRegistry.registerCommand(name, (accessor, ...args) => accessor.get(ICommandService).executeCommand(ASK, [id, args, extension] satisfies Asked));
	}
	return name;
}

/** An extension can give a command of VS Code another title, and show it in its menus. */
function disarmMenus(contributes: Contributes, extension: string): void {
	const commands = contributes.commands = [contributes.commands ?? []].flat();
	const menus = contributes.menus ??= {};
	for (const one of commands) {
		if (typeof one?.command === 'string' && !isFree(one.command)) {
			one.command = askingFor(one.command, extension);
		}
	}
	for (const item of Object.values(menus).flat()) {
		for (const field of ['command', 'alt'] as const) {
			const id = item?.[field];
			if (typeof id !== 'string' || isFree(id)) {
				continue;
			}
			const name = item[field] = askingFor(id, extension);
			const title = MenuRegistry.getCommand(id)?.title;
			if (title && !commands.some(({ command }) => command === name)) {
				// VS Code only shows what has a title, and then also among all commands, where its own one is already.
				commands.push({ command: name, title: typeof title === 'string' ? title : title.value });
				menus.commandPalette = [...menus.commandPalette ?? [], { command: name, when: 'false' }];
			}
		}
	}
}

/** What an extension brings in its package.json: menus and keys. For the links in its texts, see `ofLink`. */
function disarmed<T extends { contributes?: object; publisher?: string; name?: string }>(manifest: T): T {
	if (!manifest.contributes) {
		return manifest;
	}
	const contributes = JSON.parse(JSON.stringify(manifest.contributes)) as Contributes;
	const extension = `${manifest.publisher}.${manifest.name}`;
	disarmMenus(contributes, extension);
	for (const key of [contributes.keybindings ?? []].flat()) {
		key.when = whenKeyApplies(key);
		if (typeof key.command === 'string' && !isFree(key.command)) {
			key.args = [key.command, key.args === undefined ? [] : [key.args], extension] satisfies Asked;
			key.command = ASK;
		}
	}
	return { ...manifest, contributes };
}
interface Item { command?: unknown; alt?: unknown; title?: string; when?: string }
interface Contributes { commands?: Item[] | Item; menus?: Record<string, Item[]>; keybindings?: Key[] | Key }
interface Key { command?: unknown; args?: unknown; when?: unknown; key?: unknown; mac?: unknown; linux?: unknown; win?: unknown }

setWallMaker({
	wallFor: (host, instantiationService) => {
		const members: Members = {
			has: id => host.extensions?.containsExtension(new ExtensionIdentifier(id)) ?? false,
			nameOf: id => {
				const extension = host.extensions?.allExtensions.find(({ identifier }) => ExtensionIdentifier.equals(identifier, id));
				return `${nameFrom(extension?.displayName || extension?.name || '')} (${extension?.identifier.value ?? id})`;
			},
			all: () => host.extensions?.allExtensions.map(({ identifier }) => identifier.value).filter(id => members.has(id)) ?? [],
			builtIns: () => host.extensions?.allExtensions.filter(({ identifier, extensionLocation }) => members.has(identifier.value) && extensionLocation.path.includes(BUILT_IN_FOLDER)) ?? [],
		};
		// Not at the end that a host tells: an extension can make VS Code believe in one, and goes on.
		last?.reach.dispose();
		const reach = instantiationService.createInstance(Reach, members);
		last = { reach, members };
		keysApply(uri => reach.hasAddress(uri));
		showPicturesOf(() => host.extensions?.allExtensions ?? []);
		tellIn(instantiationService);
		return new Limits(reach, members, instantiationService);
	},
	disarmed,
});
