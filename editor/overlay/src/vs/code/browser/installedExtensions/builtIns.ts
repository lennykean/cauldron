// The extensions that VS Code itself brings along, next to installed ones that need them.
//
// An extension can ask for another one and use what it offers, or even change its code while it loads. Both only work in
// the same worker. Those that Cauldron brings are in the other one, because they can do more: ours for Git knows the way
// to the logins. So when an installed extension asks for one of them, and the person agrees, VS Code's own one takes its
// place, unchanged and with the rights of an installed one. There is never a second one that works on the same project.
//
// Nothing here knows the name of an extension. extension/extension-packs/build.ts makes what the page reads here.

import { URI } from '../../../base/common/uri.js';
import { localize } from '../../../nls.js';
import { localizeManifest } from '../../../platform/extensionManagement/common/extensionNls.js';
import type { ITranslations } from '../../../platform/extensionManagement/common/extensionNls.js';
import { ExtensionType, TargetPlatform, type ExtensionIdentifier, type IExtension, type IExtensionDescription, type IExtensionManifest } from '../../../platform/extensions/common/extensions.js';
import type { ILogService } from '../../../platform/log/common/log.js';
import { toExtension, toExtensionDescription } from '../../../workbench/services/extensions/common/extensions.js';
import { keep, tell } from './failures.js';
import { nameFrom } from './reach.js';
import { BUILT_IN_FOLDER, hasProject, isFromPage, isInstalled } from './wall.js';

/** From extension/extension-packs/build.ts. */
interface Index {
	version: string;
	extensions: { folder: string; manifest: IExtensionManifest; texts: ITranslations }[];
	missing: { id: string; name: string }[];
}

/**
 * What the person has decided for the ones that each installed extension has asked for: whether they run next to it. An
 * extension only asks, because ours can do something that the other one cannot. Only the page can write this.
 */
const MEMORY = 'cauldron.builtInsForInstalled';
/** By the extension, and then by the one that it has asked for. A decision for one project has the project before that name. */
type Decisions = Record<string, Record<string, boolean>>;

/** Nothing, if the window has only Cauldron's own pages. */
export const projectOfWindow = (): string => new URLSearchParams(location.search).get('project') ?? '';
const here = (id: string) => `${encodeURIComponent(projectOfWindow())} ${id}`;

const key = (id: string) => id.toLowerCase();
const idOf = ({ publisher, name }: IExtensionManifest) => key(`${publisher}.${name}`);

const base = () => new URL(`..${BUILT_IN_FOLDER}`, (globalThis as unknown as { _VSCODE_FILE_ROOT: string })._VSCODE_FILE_ROOT);

let index: Promise<Index> | undefined;
/** Half a megabyte, which only those load who have such an extension. */
const getIndex = (): Promise<Index> => index ??= fetch(new URL('index.json', base())).then(response => {
	if (!response.ok) {
		throw new Error(`The list of VS Code's own extensions did not come: ${response.status}`);
	}
	return response.json();
}).catch(error => {
	index = undefined;
	throw error;
});

function read(): Decisions {
	try {
		return JSON.parse(localStorage.getItem(MEMORY) ?? '{}');
	} catch {
		return {};
	}
}

/** What holds in this window for the ones that an extension has asked for. */
function decisionsOf(extension: string): Record<string, boolean> {
	const all = Object.entries(read()[extension] ?? {});
	const everywhere = all.filter(([id]) => !id.includes(' '));
	const onlyHere = all.filter(([id]) => id.includes(' ') && id === here(id.split(' ')[1])).map(([id, isWanted]) => [id.split(' ')[1], isWanted] as const);
	return Object.fromEntries([...everywhere, ...onlyHere]);
}

/** For the next start, and for all projects of the person unless they have said that it is only for this one. */
function remember(by: string, ids: readonly string[], isWanted: boolean, isOnlyHere = false): void {
	if (!ids.length) {
		return;
	}
	const decisions = read();
	decisions[key(by)] = { ...decisions[key(by)], ...Object.fromEntries(ids.map(id => [isOnlyHere ? here(key(id)) : key(id), isWanted])) };
	localStorage.setItem(MEMORY, JSON.stringify(decisions));
}

/** When somebody removes the extension. So whoever installs it again can decide again. */
export function forgetBuiltInsFor(id: string): void {
	const { [key(id)]: old, ...others } = read();
	asked.delete(key(id));
	if (open.delete(key(id))) {
		askSoon();
	}
	if (old) {
		localStorage.setItem(MEMORY, JSON.stringify(others));
	}
}

/** What our own one says in its package.json for the time when VS Code's runs in its place. */
interface InOurPlace {
	/** Settings that begin with another value here. */
	defaults?: Record<string, unknown>;
	/** What has to run before these commands, for example a question that the other one cannot know. */
	before?: { commands: string; run: string }[];
	/** Whether it may give variables to terminals. */
	terminals?: boolean;
}
const inOurPlace = (id: string): InOurPlace => (ours.get(id)?.manifest as { cauldron?: { inOurPlace?: InOurPlace } } | undefined)?.cauldron?.inOurPlace ?? {};

export const mayChangeTerminals = (id: string): boolean => inOurPlace(key(id)).terminals !== false;

/** The command that comes before one of VS Code's own extensions, if there is one. It returns false if the other one should not run. */
export function commandBefore(id: string): string | undefined {
	for (const other of ours.keys()) {
		const first = inOurPlace(other).before?.find(({ commands }) => new RegExp(commands).test(id));
		if (first) {
			return first.run;
		}
	}
	return undefined;
}

function withDefaults(manifest: IExtensionManifest, defaults: Record<string, unknown> = {}): IExtensionManifest {
	for (const { properties = {} } of [manifest.contributes?.configuration ?? []].flat() as { properties?: Record<string, { default?: unknown }> }[]) {
		for (const [name, value] of Object.entries(defaults)) {
			if (properties[name]) {
				properties[name].default = value;
			}
		}
	}
	return manifest;
}

/** Those that have to be next to the installed ones, with what they need themselves. */
async function neighbours(installed: readonly string[], logService: ILogService): Promise<Map<string, IExtension>> {
	const wantedBy = (id: string) => Object.entries(decisionsOf(key(id))).filter(([, isWanted]) => isWanted).map(([id]) => id);
	const found = new Map<string, IExtension>();
	const asked = installed.flatMap(wantedBy);
	if (!asked.length) {
		return found;
	}
	const { version, extensions } = await getIndex();
	const offers = new Map(extensions.map(offer => [idOf(offer.manifest), offer]));
	for (const id of asked) {
		const offer = offers.get(id);
		if (offer && !found.has(id)) {
			found.set(id, {
				identifier: { id },
				type: ExtensionType.System,
				isBuiltin: true,
				manifest: localizeManifest(logService, structuredClone(offer.manifest), offer.texts),
				location: URI.parse(new URL(`${version}/extensions/${offer.folder}`, base()).href),
				targetPlatform: TargetPlatform.UNDEFINED,
				isValid: true,
				validations: [],
				preRelease: false,
			});
			// `asked` grows while this goes through it.
			asked.push(...(offer.manifest.extensionDependencies ?? []).map(key), ...wantedBy(id));
		}
	}
	return found;
}

/** Ours, for when nobody needs the others any more. */
const ours = new Map<string, IExtension>();
interface Change { toAdd: IExtension[]; toRemove: string[] }

/**
 * Whether VS Code's own one runs in the place of ours. Its version or its platform can be another one than the list of
 * extensions has. No restart changes that, so nobody should be told to restart for it.
 */
export const isNeighbour = (extension: Pick<IExtensionDescription, 'extensionLocation'>): boolean => isFromPage(extension) && extension.extensionLocation.path.includes(BUILT_IN_FOLDER);

/** What has to be different at this start. `all` are the extensions of the window that somebody has not switched off. */
export async function changeOfBuiltIns(all: readonly IExtensionDescription[], logService: ILogService): Promise<Change> {
	const change: Change = { toAdd: [], toRemove: [] };
	// Somebody who has agreed already can switch the extension off and on again, and then it needs another start.
	asked.clear();
	const wanted = await neighbours(all.filter(extension => isInstalled(extension) && !isNeighbour(extension)).map(({ identifier }) => identifier.value), logService);
	const now = new Map(all.map(extension => [key(extension.identifier.value), extension]));
	for (const [id, extension] of now) {
		if (isNeighbour(extension) && !wanted.has(id)) {
			change.toRemove.push(extension.identifier.value);
			change.toAdd.push(...ours.has(id) ? [ours.get(id)!] : []);
		}
	}
	for (const [id, neighbour] of wanted) {
		const extension = now.get(id);
		if (extension && isNeighbour(extension)) {
			continue;
		}
		if (extension) {
			// Also one from the store that calls itself the same.
			change.toRemove.push(extension.identifier.value);
			if (!isInstalled(extension)) {
				ours.set(id, toExtension(extension));
			}
		}
		withDefaults(neighbour.manifest, inOurPlace(id).defaults);
		change.toAdd.push(neighbour);
	}
	return change;
}

/** The same for the list of a window that starts. */
export async function withBuiltIns(all: IExtensionDescription[], isEnabled: (extension: IExtension) => boolean, logService: ILogService): Promise<IExtensionDescription[]> {
	try {
		const { toAdd, toRemove } = await changeOfBuiltIns(all.filter(extension => isEnabled(toExtension(extension))), logService);
		const gone = new Set(toRemove.map(key));
		return [...all.filter(({ identifier }) => !gone.has(key(identifier.value))), ...toAdd.map(extension => toExtensionDescription(extension))];
	} catch (error) {
		// Without them, some installed extensions do less. Without a list, no extension would run.
		logService.error(error);
		return all;
	}
}

/** One question for all extensions that wait for an answer, so that five new ones do not ask five times. */
export interface Question {
	/** The extensions that have asked. */
	names: string[];
	/** The ones of VS Code that they have asked for. */
	wanted: string[];
	decide(isWanted: boolean, isOnlyHere?: boolean): void;
	/** When the person closes it without an answer. It comes again after the next start. */
	drop(): void;
}
export interface Listener {
	/** Shows this question in place of the last one, or none any more. */
	ask(question: Question | undefined): void;
	/** Some that `by` has asked for cannot come. */
	tellMissing(by: ExtensionIdentifier, name: string, missing: string[]): void;
}
let listener: Listener | undefined;
export const listenToMissed = (one: Listener): void => void (listener = one);

function nameOf({ manifest: { name, displayName = name }, texts }: Index['extensions'][number]): string {
	const text = texts[/^%(.*)%$/.exec(displayName)?.[1] ?? ''];
	return (typeof text === 'string' ? text : text?.message) ?? displayName;
}

type Known = Map<string, { name: string; isOffered: boolean }>;
let known: Promise<Known> | undefined;
const getKnown = () => known ??= getIndex().then(({ extensions, missing }): Known => new Map<string, { name: string; isOffered: boolean }>([
	...missing.map(({ id, name }) => [key(id), { name, isOffered: false }] as const),
	...extensions.map(offer => [idOf(offer.manifest), { name: nameOf(offer), isOffered: true }] as const),
])).catch(error => {
	known = undefined;
	throw error;
});

/** What each one has asked for since the last start. Only names of VS Code's own come in here, so it stays small. */
const asked = new Map<string, Set<string>>();

/** What an extension has asked for, and nobody has told or asked the person yet. */
interface Open { by: ExtensionIdentifier; name: string; wanted: Set<string>; missing: Set<string> }
const open = new Map<string, Open>();
/** Those that ask for one often ask for others right after it, and people install more than one at a time. */
const MOMENT = 1000;
let soon: ReturnType<typeof setTimeout> | undefined;
const askSoon = () => void (soon ??= setTimeout(() => {
	soon = undefined;
	getKnown().then(ask, () => { });
}, MOMENT));

function ask(found: Known): void {
	const names = (ids: Iterable<string>) => [...ids].map(id => found.get(id)!.name);
	for (const [extension, { by, name, wanted, missing }] of open) {
		if (missing.size) {
			listener?.tellMissing(by, name, names(missing));
			// There is nothing to decide about these, so once is enough.
			remember(extension, [...missing], false);
			missing.clear();
		}
		if (!wanted.size) {
			open.delete(extension);
		}
	}
	// An answer is only for what the person has seen, and more can come while they read.
	const seen = [...open].map(([extension, { name, wanted }]) => ({ extension, name, wanted: [...wanted] }));
	const drop = () => {
		for (const { extension, wanted } of seen) {
			wanted.forEach(id => open.get(extension)?.wanted.delete(id));
			if (!open.get(extension)?.wanted.size) {
				open.delete(extension);
			}
		}
	};
	listener?.ask(seen.length ? {
		names: seen.map(({ name }) => name),
		wanted: names(new Set(seen.flatMap(({ wanted }) => wanted))),
		decide: (isWanted, isOnlyHere) => {
			seen.forEach(({ extension, wanted }) => remember(extension, wanted, isWanted, isOnlyHere));
			drop();
		},
		drop,
	} : undefined);
}

/**
 * An installed extension has asked for one that is not next to it. Most of these are other ones from the store, and
 * nothing happens. The caller is a stranger: it hears nothing back, and can do no more than ask the person once.
 *
 * `isNeeded` says that its manifest names the other one as a dependency, so it did not start. Returns whether the other
 * one is one of VS Code's own, and the person hears of it from here.
 */
export async function missed(by: IExtensionDescription | undefined, id: unknown, isNeeded = false): Promise<boolean> {
	if (!by || !isInstalled(by) || typeof id !== 'string' || id.length > 200) {
		return false;
	}
	const found = await getKnown();
	const [extension, wanted] = [key(by.identifier.value), key(id)];
	const other = found.get(wanted);
	if (!other) {
		return false;
	}
	const isRefused = decisionsOf(extension)[wanted] === false;
	if (isNeeded && (isRefused || !other.isOffered)) {
		const name = nameFrom(by.displayName || by.name);
		tell(by.identifier, other.isOffered
			? localize('needs one that is off', "'{0}' does not start without '{1}', which you did not allow. Reinstall it to choose again.", name, other.name)
			: localize('needs one that cannot run', "'{0}' does not start without '{1}', which cannot run here.", name, other.name),
			localize('does not start without', "Does not start without '{0}'", other.name));
	}
	// The person has heard this before, and it is still true.
	if (isRefused && !isNeeded && !other.isOffered) {
		keep(by.identifier, localize('misses one built-in extension', "'{0}' asks for '{1}', which cannot run here. Some features may not work.", nameFrom(by.displayName || by.name), other.name));
	}
	// One that is wanted already, but is not there, also needs a start.
	if (isRefused) {
		return true;
	}
	const all = asked.get(extension) ?? new Set();
	asked.set(extension, all);
	if (all.has(wanted) || isNeeded && !other.isOffered) {
		return true;
	}
	all.add(wanted);
	const one = open.get(extension) ?? { by: by.identifier, name: nameFrom(by.displayName || by.name), wanted: new Set(), missing: new Set() };
	open.set(extension, one);
	const list = other.isOffered ? one.wanted : one.missing;
	// After a start, all of them ask again, and the question can still be there.
	if (!list.has(wanted)) {
		list.add(wanted);
		askSoon();
	}
	return true;
}

/** For each of VS Code's own ones: the names in the manifests of others that it reads itself, such as those of plugins. */
let readers: Promise<Map<string, string[]>> | undefined;
const getReaders = () => readers ??= getIndex().then(async ({ version, extensions }) => new Map(await Promise.all(extensions.map(async ({ folder, manifest }): Promise<[string, string[]]> => {
	// It looks into both workers.
	if (manifest.enabledApiProposals?.includes('extensionsAny')) {
		return [idOf(manifest), []];
	}
	// VS Code's own ones describe these names, so that whoever writes a manifest gets help with them.
	const schemas = (manifest.contributes?.jsonValidation ?? []).filter(({ fileMatch, url }) => [fileMatch].flat().includes('package.json') && url.startsWith('./'));
	const names = await Promise.all(schemas.map(async ({ url }) => {
		const response = await fetch(new URL(`${version}/extensions/${folder}/${url}`, base()));
		if (!response.ok) {
			throw new Error(`What ${folder} reads from others did not come: ${response.status}`);
		}
		return Object.keys((await response.json()).properties?.contributes?.properties ?? {});
	}));
	return [idOf(manifest), names.flat()];
})))).catch(error => {
	readers = undefined;
	throw error;
});

/** `css.customData` is `{ "css": { "customData": [...] } }` in a manifest, and `markdown.previewStyles` is one name. */
function contributes({ contributes }: IExtensionDescription, name: string): boolean {
	const all = contributes as Record<string, unknown> | undefined;
	const value = all?.[name] ?? name.split('.').reduce<unknown>((part, key) => (part as Record<string, unknown> | undefined)?.[key], all);
	return Array.isArray(value) ? value.length > 0 : !!value;
}

/**
 * Many extensions only name something in their manifest that one of VS Code's own reads, for example a plugin for
 * TypeScript, and never ask for it in their code. It cannot see them from the other worker, so this counts as asking.
 */
export async function missedByManifests(all: readonly IExtensionDescription[]): Promise<void> {
	const installed = all.filter(extension => isInstalled(extension) && !isNeighbour(extension) && extension.contributes);
	if (!hasProject() || !installed.length) {
		return;
	}
	const present = new Set(all.filter(isNeighbour).map(({ identifier }) => key(identifier.value)));
	for (const [id, names] of await getReaders()) {
		for (const extension of present.has(id) ? [] : installed) {
			if (names.some(name => contributes(extension, name))) {
				await missed(extension, id);
			}
		}
	}
}
