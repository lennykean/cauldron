// Installed extensions that have replaced themselves in one project: see replacing.ts for the question before that.
//
// Some extensions in the store are only a loader, which downloads the package for the platform into the project. That
// package comes from the container of one project, and nobody has checked it. So it only runs there. All other projects,
// and the list of extensions, keep the one from the store.
//
// Nothing here knows the name of an extension.

import * as semver from '../../../base/common/semver/semver.js';
import { language } from '../../../base/common/platform.js';
import { URI } from '../../../base/common/uri.js';
import { localizeManifest, type ITranslations } from '../../../platform/extensionManagement/common/extensionNls.js';
import { ExtensionType, parseEnabledApiProposalNames, TargetPlatform, type IExtension, type IExtensionDescription, type IExtensionManifest, type IRelaxedExtensionManifest } from '../../../platform/extensions/common/extensions.js';
import type { ILogService } from '../../../platform/log/common/log.js';
import { toExtension, toExtensionDescription } from '../../../workbench/services/extensions/common/extensions.js';
import { projectOfWindow } from './builtIns.js';
import { FILE_SCHEME, fileAt, pathOf } from './fileAddress.js';
import { preparePictures } from './filesOfFiles.js';
import { openInPage, type PackInPage } from './pack.js';
import { forgetFile, getFile } from './packs.js';
import { isInstalled } from './wall.js';

const MEMORY = 'cauldron.replacedExtensions';
/** The hash is of the whole file, and its address in this browser. */
interface Replacement { hash: string; version: string }
/** By the ID of the extension, and then by the project. Only the page can write this. */
type Replacements = Record<string, Record<string, Replacement>>;

const key = (id: string) => id.toLowerCase();

function read(): Replacements {
	try {
		return JSON.parse(localStorage.getItem(MEMORY) ?? '{}');
	} catch {
		return {};
	}
}

const isUsed = (hash: string, all: Replacements): boolean => Object.values(all).some(projects => Object.values(projects).some(one => one.hash === hash));

/** Writes it, and removes the files that nobody needs any more. `kept` is one that the list of extensions still needs. */
async function write(change: (all: Replacements) => void, kept?: string): Promise<void> {
	const all = read();
	const before = Object.values(all).flatMap(projects => Object.values(projects)).map(({ hash }) => hash);
	change(all);
	localStorage.setItem(MEMORY, JSON.stringify(all));
	await Promise.all(before.filter(hash => hash !== kept && !isUsed(hash, all)).map(forgetFile));
}

export const replacementOf = (id: string): Replacement | undefined => read()[key(id)]?.[projectOfWindow()];

/** For this project, from the next start of the extensions on. */
export const remember = (id: string, replacement: Replacement, kept?: string): Promise<void> =>
	write(all => void ((all[key(id)] ??= {})[projectOfWindow()] = replacement), kept);

/** In all projects, when somebody removes the extension. */
export async function forgetReplacementsOf(id: string): Promise<void> {
	if (read()[key(id)]) {
		await write(all => delete all[key(id)]);
	}
}

/** Whether this one runs in the place of the one in the list. */
export function isReplacement({ identifier, extensionLocation }: Pick<IExtensionDescription, 'identifier' | 'extensionLocation'>): boolean {
	const hash = fileAt(extensionLocation)?.hash;
	return !!hash && replacementOf(identifier.value)?.hash === hash;
}

/** The same, if the list has no newer one. No restart changes that, so nobody should be told to restart for it. */
export const runsInPlaceOf = (running: IExtensionDescription, listed: string): boolean => isReplacement(running) && !semver.gt(listed, running.version);

async function textsOf(pack: PackInPage): Promise<ITranslations[]> {
	const names = [`package.nls.${language.toLowerCase()}.json`, 'package.nls.json'].filter(name => pack.files.has(name));
	return Promise.all(names.map(async name => JSON.parse(new TextDecoder().decode(await pack.read(name)))));
}

async function extensionFor(old: IExtension, { hash, version }: Replacement, logService: ILogService): Promise<IExtension> {
	const pack = await openInPage(await getFile(hash));
	const manifest: IRelaxedExtensionManifest = JSON.parse(new TextDecoder().decode(await pack.read('package.json')));
	const [texts, others] = await textsOf(pack);
	if (manifest.enabledApiProposals) {
		manifest.enabledApiProposals = parseEnabledApiProposalNames([...manifest.enabledApiProposals]);
	}
	const location = URI.from({ scheme: FILE_SCHEME, path: pathOf(hash, old.identifier.id, version) });
	await preparePictures(location);
	return {
		identifier: old.identifier,
		type: ExtensionType.User,
		isBuiltin: false,
		manifest: texts ? localizeManifest(logService, manifest as IExtensionManifest, texts, others) : manifest as IExtensionManifest,
		location,
		targetPlatform: TargetPlatform.UNIVERSAL,
		isValid: true,
		validations: [],
		preRelease: false,
	};
}

interface Change { toAdd: IExtension[]; toRemove: string[] }

/** What has to be different at this start. `all` are the extensions that would run without this. */
export async function changeOfReplaced(all: readonly IExtensionDescription[], logService: ILogService): Promise<Change> {
	const change: Change = { toAdd: [], toRemove: [] };
	if (!localStorage.getItem(MEMORY)) {
		return change;
	}
	for (const extension of all.filter(isInstalled)) {
		const id = extension.identifier.value;
		const replacement = replacementOf(id);
		// The store can have a newer one by now, which brings its own package, or asks again.
		if (!replacement || isReplacement(extension) || semver.lt(replacement.version, extension.version)) {
			continue;
		}
		try {
			change.toAdd.push(await extensionFor(toExtension(extension), replacement, logService));
			change.toRemove.push(id);
		} catch (error) {
			// The browser can have thrown the file away. Then the one from the store runs, and can ask again.
			logService.error(`The package with which ${id} has replaced itself is not here:`, error);
		}
	}
	return change;
}

/** The same for the list of a window that starts. */
export async function withReplaced(all: IExtensionDescription[], logService: ILogService): Promise<IExtensionDescription[]> {
	const { toAdd, toRemove } = await changeOfReplaced(all, logService);
	const gone = new Set(toRemove.map(key));
	return [...all.filter(({ identifier }) => !gone.has(key(identifier.value))), ...toAdd.map(extension => toExtensionDescription(extension))];
}
