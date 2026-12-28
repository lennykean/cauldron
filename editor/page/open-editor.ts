// Opens VS Code in a page. The page can belong to a Chrome extension or to a normal web site.
//
// Everything here uses options that VS Code offers to sites that embed it. It knows nothing about containers
// or about Chrome: whoever embeds the editor passes in what it needs.

import type { AgentPrograms } from '../overlay/src/vs/code/browser/chromeExtension/agent-programs.ts';
import type { WorkbenchBackupBridge } from '../overlay/src/vs/code/browser/chromeExtension/editor-backup-types.ts';
import type { TerminalPrograms } from '../overlay/src/vs/code/browser/chromeExtension/terminal-programs.ts';

/** A VS Code extension that belongs to the product. */
export interface BuiltInExtension {
	/** `publisher.name`, as in its package.json. */
	id: string;
	/** The address of its folder. */
	location: string;
	/**
	 * Returns its end of a new message channel. VS Code extensions run in a sandboxed page without access to
	 * Chrome or to stored data, so this is their only way to the page. They find it in
	 * `context.messagePassingProtocol`.
	 *
	 * It is called each time VS Code starts its extensions: again after a crash, and when the user restarts them.
	 */
	connect?(): MessagePort;
}

export interface Folder {
	/** Its address. */
	uri: string;
	/** What VS Code keeps for the window has this name: open tabs, breakpoints and so on. Otherwise it depends on the address. */
	id?: string;
	/** What stands next to its name at the top of the explorer. */
	where?: string;
	/** What people call it. Otherwise it is the name of the folder. */
	name?: string;
	/** The address of the user's own folder, which is shown as `~`. */
	home?: string;
}

export interface EditorOptions {
	/** The address of the folder with `vscode` and `webview` in it, with a slash at the end. */
	location: string;
	/** One with the ID of an extension of VS Code takes its place. */
	extensions: BuiltInExtension[] | Promise<BuiltInExtension[]>;
	/** The folder to open, unless the page's address names another one. Without a folder, `home` is shown. */
	folder?: Folder | Promise<Folder | undefined>;
	/**
	 * The name of a workspace that is open while no folder is, and people see what is after the last `/`. The browser keeps it. A window can only add and
	 * remove folders while it has a workspace. Otherwise, VS Code loads the page again for that.
	 */
	workspace?: string | Promise<string>;
	/** What a window without a folder is about, in its title. It has nothing to work with, so the explorer says why. */
	title?: string | Promise<string | undefined>;
	/** The view of a built-in extension that comes first in the activity bar. */
	home?: {
		/** The names of the view container and of one of its views, as in the extension's package.json. */
		container: string;
		view: string;
		title: string;
		/** The address of an SVG file, or the name of one of VS Code's own icons. */
		icon: string;
	};
	/** Starts the programs of terminals and tasks: see overlay/src/vs/code/browser/chromeExtension/terminals.ts. Without it, there are none. */
	terminals?: TerminalPrograms | Promise<TerminalPrograms>;
	/** Adds the panel for coding agents: see overlay/src/vs/code/browser/chromeExtension/agents.ts. It needs `terminals`. */
	agents?: AgentPrograms | Promise<AgentPrograms | undefined>;
	/** Commands that VS Code extensions can run in the page. */
	commands?: { id: string; run(...args: any[]): unknown }[];
	/** Other defaults for VS Code's settings. The user can still change them. */
	settings?: Record<string, unknown>;
	/**
	 * Where webviews run, if they can have an origin of their own: the address of the folder `webview` under
	 * another name, such as `http://webview-{{uuid}}.example.com/webview`. VS Code fills in the name. Without it,
	 * their origin is `null`, and so is that of every page that they show in a frame.
	 */
	webviews?: string;
	/**
	 * Returns a port for the worker of the extensions that people install, each time that it starts. Unlike `connect` of
	 * our own ones, it has to be harmless: whoever has it is a stranger.
	 */
	openDoors?(): { port: MessagePort; close(): void };
	/**
	 * Where the browser finds a server that extensions and links know as `http://localhost:8080`. Null if it is
	 * nowhere else. VS Code asks before it opens an address, and for `env.asExternalUri`.
	 */
	publicAddress?(address: string): string | null;
	/**
	 * Whose page this is: one of Cauldron itself, one of the container of this window, or another. An installed extension can
	 * only open the second kind without a question. Without this function, all are others.
	 */
	ownerOfPage?(address: string): Promise<'cauldron' | 'project' | 'other'>;
	/** The ID of the container of this window. It is part of the addresses of views, so that the machine knows whose they are. */
	ownerOfViews?(): Promise<string | undefined>;
	/** Whether the container that the extensions have started in still runs. If not, whoever waits for the next one starts them again. */
	containerStillRuns?(): Promise<boolean>;
	/** The name in the title of the window. */
	name?: string;
	/** At the left of the status bar is the name of the folder, or that of the window. A click runs this command. */
	place?: { tooltip: string; command: string };
	/** The extensions that somebody has installed do not run in this window. Those without any code, such as themes, stay. */
	onlyBuiltIn?: boolean | Promise<boolean>;
	/** Values for VS Code's own storage, for choices that have no setting. They only count until the user chooses. */
	storage?: Record<string, string>;
	/** Optional pre-startup recovery hook run before VS Code discovers Hot Exit backups for a project folder. */
	startupBackupRecovery?: {
		run(bridge: WorkbenchBackupBridge, workspaceId: string | undefined): Promise<void>;
		onFailure?(error: unknown, workspaceId: string | undefined): void;
	};
}

/** The part of VS Code's module that is used here. */
interface Workbench {
	create(container: HTMLElement, options: object): void;
	setAgents(programs: AgentPrograms): void;
	setDoors(open: () => { port: MessagePort; close(): void }): void;
	setOwnerOfViews(find: () => Promise<string | undefined>): void;
	setContainerStillRuns(find: () => Promise<boolean>): void;
	setOwnerOfPages(find: (address: string) => Promise<'cauldron' | 'project' | 'other'>): void;
	addFirstViewContainer(id: string, title: string, icon: string): void;
	setStorageDefaults(values: Record<string, string>): void;
	setTerminals(programs: TerminalPrograms): void;
	setTitle(format: string): void;
	setWhereFolderIs(text: string): void;
	setTitleButton(options: { name: string; tooltip: string; command: string }): { label: string; tooltip: string; command: string; rename(name: string): void };
	getEditorBackups(): WorkbenchBackupBridge;
	setStartupBackupRecovery?(run: (bridge: WorkbenchBackupBridge) => Promise<void>, onFailure?: (error: unknown) => void): void;
	commands: { executeCommand(id: string, ...args: unknown[]): Promise<any> };
	window: { showInformationMessage(message: string, ...answers: string[]): Promise<string | undefined> };
	URI: { parse(text: string): any; revive(uri: unknown): any };
}

/** Resolves as soon as VS Code starts. It takes a few more seconds until everything is there. */
export async function openEditor({ location: base, extensions: builtIn, folder: defaultFolder, workspace: wantedWorkspace, title: wantedTitle, home, terminals, agents, openDoors, commands = [], settings = {}, webviews = `${base}webview`, name = 'Editor', place, onlyBuiltIn, storage = {}, publicAddress, ownerOfPage, ownerOfViews, containerStillRuns, startupBackupRecovery }: EditorOptions): Promise<Pick<Workbench, 'commands' | 'window' | 'URI' | 'getEditorBackups'> & { renamePlace(name: string): void }> {
	const code = `${base}vscode/out/`;
	// VS Code finds its other files through this address.
	Object.assign(globalThis, { _VSCODE_FILE_ROOT: code });
	await Promise.all([addStyles(`${code}vs/code/browser/chromeExtension/workbench.css`), import(/* @vite-ignore */ `${code}nls.messages.js`)]);
	const [workbench, wanted, programs, extensions, agentPrograms, isAlone, workspace, title] = await Promise.all([import(/* @vite-ignore */ `${code}vs/code/browser/chromeExtension/workbench.js`) as Promise<Workbench>, defaultFolder, terminals, builtIn, agents, onlyBuiltIn, wantedWorkspace, wantedTitle]);
	const { URI } = workbench;

	const named = new URLSearchParams(location.search).get('folder');
	// Open Folder keeps the workspace used for tabs and recovery.
	// A window with only a title (a stopped project) cannot open its folder yet.
	const folder: Folder | undefined = named && (wanted || !title) ? { ...wanted, uri: named } : wanted;
	if (home) workbench.addFirstViewContainer(home.container, home.title, home.icon);
	workbench.setStorageDefaults(storage);
	if (programs) workbench.setTerminals(programs);
	if (agentPrograms) workbench.setAgents(agentPrograms);
	// Without a project there is no container that installed extensions could use.
	if (openDoors && folder) workbench.setDoors(openDoors);
	if (ownerOfPage) workbench.setOwnerOfPages(ownerOfPage);
	if (ownerOfViews) workbench.setOwnerOfViews(ownerOfViews);
	if (containerStillRuns) workbench.setContainerStillRuns(containerStillRuns);
	// VS Code adds the name of the workspace, but people know the window by another one.
	const about = folder?.name ?? title ?? name;
	const indicator = place && workbench.setTitleButton({ name: about, ...place });
	const label = indicator ? '${cauldronPlace}' : about;
	if (folder?.name || workspace) workbench.setTitle(`\${dirty}${label}\${separator}\${activeEditorShort}`);
	if (folder?.where) workbench.setWhereFolderIs(folder.where);
	if (startupBackupRecovery) {
		const workspaceId = folder ? folder.id ?? 'folder-' + folder.uri : 'workspace-' + (workspace ?? name);
		if (!workbench.setStartupBackupRecovery) startupBackupRecovery.onFailure?.(new Error('Backup service unavailable.'), workspaceId);
		workbench.setStartupBackupRecovery?.(
			(bridge) => startupBackupRecovery.run(bridge, workspaceId),
			(error) => startupBackupRecovery.onFailure?.(error, workspaceId),
		);
	}

	workbench.create(document.body, {
		// Extensions may use what is not final in VS Code's API, if they say so: like --enable-proposed-api without names.
		// Ours need messages to the page, and search in their files. Microsoft's build has a list of names for the others.
		// What a call of an installed one may do is decided at the wall: see installedExtensions/.
		enabledExtensionProposedApi: [],
		workspaceProvider: {
			workspace: folder ? { folderUri: URI.parse(folder.uri), id: folder.id } : workspace ? { workspaceUri: URI.parse(`vscode-userdata:/User/${workspace.split('/').map(encodeURIComponent).join('/')}.code-workspace`) } : undefined,
			trusted: true,
			// See patches/17-window-without-installed-extensions.patch.
			payload: isAlone ? [['disableExtensions', 'true']] : undefined,
			async open(target: { folderUri?: unknown } | undefined, options?: { reuse?: boolean }) {
				if (target?.folderUri && options?.reuse && workspace && !folder) {
					await workbench.commands.executeCommand('_files.windowOpen', [target], { addMode: true });
					return true;
				}
				const url = new URL(location.href);
				url.searchParams.delete('folder');
				if (target?.folderUri) url.searchParams.set('folder', URI.revive(target.folderUri).toString());
				if (options?.reuse) location.href = url.href;
				else window.open(url.href, '_blank');
				return true;
			},
		},
		additionalBuiltinExtensions: extensions.map(({ location }) => URI.parse(location)),
		// VS Code reads this each time it starts the extensions, and a port can only be handed over once.
		get messagePorts() {
			return new Map(extensions.flatMap(({ id, connect }) => (connect ? [[id, connect()]] : [])));
		},
		commands: commands.map(({ id, run }) => ({ id, handler: run })),

		userHome: folder?.home && URI.parse(folder.home),
		windowIndicator: indicator ?? (place && { label: about, ...place }),

		// The first time in a folder, these are its files and a terminal, and after that whatever was open last.
		defaultLayout: folder ? { views: [{ id: 'workbench.explorer.fileView' }, ...(programs ? [{ id: 'terminal' }] : [])] } : title ? { views: [{ id: 'workbench.explorer.emptyView' }], force: true } : home && { views: [{ id: home.view }], force: true },

		webviewEndpoint: webviews,
		async resolveExternalUri(uri: { scheme: string; authority: string; with(change: object): unknown }) {
			const address = publicAddress?.(`${uri.scheme}://${uri.authority}`);
			return address ? uri.with({ scheme: new URL(address).protocol.slice(0, -1), authority: new URL(address).host }) : uri;
		},
		productConfiguration: {
			nameShort: name,
			nameLong: name,
			enableTelemetry: false,
			// Microsoft only allows its Marketplace to be used with its own products.
			extensionsGallery: {
				serviceUrl: 'https://open-vsx.org/vscode/gallery',
				itemUrl: 'https://open-vsx.org/vscode/item',
				resourceUrlTemplate: 'https://open-vsx.org/vscode/unpkg/{publisher}/{name}/{version}/{path}',
				controlUrl: '',
				publisherUrl: '',
				nlsBaseUrl: '',
			},
			linkProtectionTrustedDomains: ['https://open-vsx.org'],
		},
		configurationDefaults: {
			'chat.disableAIFeatures': true,
			'telemetry.telemetryLevel': 'off',
			'window.titleSeparator': ': ',
			'workbench.startupEditor': 'none',
			// Light or dark, like the rest of the computer.
			'window.autoDetectColorScheme': true,
			// The language of the browser is not one that a container has to know.
			'terminal.integrated.detectLocale': 'off',
			'terminal.integrated.tabs.focusMode': 'singleClick',
			// The way to the agent and back also has to work in its own terminal.
			'terminal.integrated.commandsToSkipShell': ['cauldron.agents.switch', 'cauldron.agents.newLine', 'cauldron.marks.next', 'cauldron.marks.previous', '-notifications.hideToasts'],
			...settings,
		},
	});
	return {
		commands: workbench.commands, window: workbench.window, URI: workbench.URI, getEditorBackups: workbench.getEditorBackups,
		renamePlace(value) {
			indicator?.rename(value);
			programs?.dispatchEvent(new Event('change'));
		},
	};
}

function addStyles(href: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const link = document.createElement('link');
		link.rel = 'stylesheet';
		link.href = href;
		link.onload = () => resolve();
		link.onerror = () => reject(new Error(`Cannot load ${href}`));
		document.head.append(link);
	});
}
