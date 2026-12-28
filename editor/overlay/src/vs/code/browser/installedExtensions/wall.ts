// Where VS Code meets the wall around installed extensions. VS Code's own files import only this one, which needs nothing
// of the workbench itself: limits.ts puts the wall here before VS Code starts.

import { joinPath } from '../../../base/common/resources.js';
import type { URI } from '../../../base/common/uri.js';
import type { IExtensionDescription } from '../../../platform/extensions/common/extensions.js';
import type { IInstantiationService } from '../../../platform/instantiation/common/instantiation.js';
import { ExtensionHostKind } from '../../../workbench/services/extensions/common/extensionHostKind.js';
import type { IExtensionHost } from '../../../workbench/services/extensions/common/extensions.js';
import { forgetLanguages } from './languages.js';
import { servePacks } from './packs.js';
import type { Proxied, ProxyIdentifier } from '../../../workbench/services/extensions/common/proxyIdentifier.js';

/** VS Code's number for the second worker. The first one, 0, has only what Cauldron brings. */
export const INSTALLED = 1;
/** What the host itself writes down. The one of our own extensions has another folder. */
export const logsOfInstalled = (environment: object): URI => joinPath((environment as { extHostLogsPath: URI }).extHostLogsPath, 'installed');

interface Doors { port: MessagePort; close(): void }
let openDoors: (() => Doors) | undefined;
export const setDoors = (open: () => Doors): void => void (openDoors = open);
/** Without a project there is no container, and then nothing of a stranger runs in the window. */
export const hasProject = (): boolean => !!openDoors;
/** What the desktop's host gets of the page: its way to programs in the project, and the archives of extensions. */
export function portsOfInstalled(): { ports: Map<string, MessagePort>; dispose(): void } {
	const doors = openDoors?.();
	const ports = new Map([['packs', servePacks()]]);
	if (doors) {
		ports.set('doors', doors.port);
	}
	return {
		ports,
		dispose() {
			doors?.close();
			forgetLanguages();
		},
	};
}

/** Below this folder, the page keeps VS Code's own ones for the desktop. They come from here, and run with the installed ones: see builtIns.ts. */
export const BUILT_IN_FOLDER = '/vscode-extensions/';

type Origin = Pick<IExtensionDescription, 'extensionLocation'>;
export const isFromPage = ({ extensionLocation: { scheme, authority } }: Origin): boolean => `${scheme}://${authority}` === location.origin;

/**
 * All but those that come with Cauldron. Only the address says so: `isBuiltin` and `isUserBuiltin` are notes that VS Code
 * also makes at an installed one, for example if it has the ID of a built-in one. tests/impostor.test.mjs attacks this.
 */
export const isInstalled = (extension: Origin): boolean =>
	!isFromPage(extension) || extension.extensionLocation.path.includes(BUILT_IN_FOLDER);

export interface Wall {
	/** What the host may call, of an object on VS Code's main side. */
	answers<T extends object>(identifier: ProxyIdentifier<unknown>, actor: T): T;
	/** What VS Code calls in the host. */
	asks<T>(identifier: ProxyIdentifier<T>, proxy: Proxied<T>): Proxied<T>;
}

export interface WallMaker {
	wallFor(host: IExtensionHost, instantiationService: IInstantiationService): Wall;
	disarmed<T extends object>(manifest: T): T;
}

const NONE: Wall = { answers: (_, actor) => actor, asks: (_, proxy) => proxy };

let maker: WallMaker | undefined;
export const setWallMaker = (value: WallMaker): void => void (maker = value);

function theMaker(): WallMaker {
	if (!maker) {
		throw new Error('An installed extension came before the wall around it');
	}
	return maker;
}

export const wallFor = (host: IExtensionHost, instantiationService: IInstantiationService): Wall =>
	host.runningLocation.kind === ExtensionHostKind.LocalWebWorker && host.runningLocation.affinity === INSTALLED ? theMaker().wallFor(host, instantiationService) : NONE;

/**
 * Runs a command if an installed extension may run it when somebody presses a button for it. It takes one argument: the
 * ID, the arguments, and the ID of the extension, if it is known. That one is only for the words of a refusal.
 */
export const ASK = '_installedExtensions.run';
/** The same for a page of an installed extension, whose scripts can press its links. So this is no click of the person. */
export const ASK_FOR_PAGE = '_installedExtensions.runForPage';
export type Asked = [id: string, args: unknown[], extension?: string];

/** In the list of commands that a text allows: it allows all, and each of them has to be checked. */
const [ALL, CHECKED] = ['*', '*checked:'];
/** The list for a text of an installed extension that allows these, or all. */
export const checkedCommands = (allowed: readonly unknown[] | undefined, extension = ''): string[] =>
	[...allowed ? allowed.filter((id): id is string => typeof id === 'string' && !id.startsWith(CHECKED)) : [ALL], CHECKED + extension];
export const allowsAll = (commands: readonly string[]): boolean => commands.includes(ALL);

/** These reach every project, and the logins. */
export const isOfCauldron = (id: string): boolean => /^_?cauldron\b/i.test(id);

/**
 * What a link in a text runs. VS Code runs links in many places, and most of them do not know who has written the text. So
 * it is an installed extension: the link may do what a button of one may do, and everything else is refused.
 *
 * Only a text of Cauldron or VS Code that names the command for it runs it as it is. "All commands" names none: VS Code
 * says that of its own texts, also where it has put the words of an extension into one.
 */
export function ofLink(id: string, args: unknown[], { allowCommands, byPageOf }: { allowCommands?: boolean | readonly string[]; byPageOf?: string }): [string, unknown[]] {
	const mark = Array.isArray(allowCommands) ? (allowCommands as readonly string[]).find(one => one.startsWith(CHECKED)) : CHECKED;
	if (mark === undefined) {
		return [id, args];
	}
	// limits.ts has already changed some of them.
	const [itsId, itsArgs, extension] = id === ASK && Array.isArray(args[0]) ? args[0] as Asked : [id, args];
	const asked: Asked = [itsId, itsArgs, byPageOf ?? (mark.slice(CHECKED.length) || extension)];
	return [byPageOf === undefined ? ASK : ASK_FOR_PAGE, [asked]];
}

/** The package.json of an installed extension, in which no key and no menu runs more than its code could. */
export const disarmed = <T extends object>(manifest: T): T => theMaker().disarmed(manifest);
