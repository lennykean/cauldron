// What the project of a window has: its files, its terminals, its settings. An installed extension gets that, and what it
// has made itself. Everything else in Cauldron does not belong to it: other projects, the engine, the logins.

import { localize } from '../../../nls.js';
import { revive } from '../../../base/common/marshalling.js';
import { URI, UriComponents } from '../../../base/common/uri.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { extUri } from '../../../base/common/resources.js';
import { CommandsRegistry, ICommandService } from '../../../platform/commands/common/commands.js';
import { ConfigurationTarget } from '../../../platform/configuration/common/configuration.js';
import { Extensions, IConfigurationRegistry } from '../../../platform/configuration/common/configurationRegistry.js';
import { ExtensionIdentifier, type IExtensionDescription } from '../../../platform/extensions/common/extensions.js';
import { IFileService } from '../../../platform/files/common/files.js';
import { IInstantiationService } from '../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../platform/notification/common/notification.js';
import { Registry } from '../../../platform/registry/common/platform.js';
import { IUserDataProfilesService } from '../../../platform/userDataProfile/common/userDataProfile.js';
import { IWorkspaceContextService } from '../../../platform/workspace/common/workspace.js';
import { ICodeEditorService } from '../../../editor/browser/services/codeEditorService.js';
import { ITextModelService } from '../../../editor/common/services/resolverService.js';
import { ITerminalInstance, ITerminalService } from '../../../workbench/contrib/terminal/browser/terminal.js';
import { IAuthenticationService } from '../../../workbench/services/authentication/common/authentication.js';
import { IEditorService } from '../../../workbench/services/editor/common/editorService.js';
import { EditorResourceAccessor, SideBySideEditor } from '../../../workbench/common/editor.js';
import { IWorkbenchEnvironmentService } from '../../../workbench/services/environment/common/environmentService.js';
import { programsOfPage } from '../chromeExtension/page-programs.js';
import { mayChangeTerminals } from './builtIns.js';
import { canChange, Right, rightFor } from './commands.js';
import { areFolders } from './folders.js';
import { pageIn, pagesOf } from './pages.js';
import { logsOfInstalled } from './wall.js';

/** Files of the project, texts that somebody writes, the network, and what VS Code shows for these. */
const SCHEMES = new Set(['file', 'untitled', 'http', 'https', 'data', 'mailto', 'git', 'vscode', 'debug', 'search-editor', 'comment', 'webview-panel', 'walkThrough',
	'vscode-notebook-cell', 'vscode-notebook-cell-metadata', 'vscode-notebook-cell-output', 'vscode-notebook-cell-output-diff', 'vscode-notebook-metadata', 'vscode-interactive', 'vscode-interactive-input',
	'vscode-scm', 'vscode-terminal', 'vscode-test-data']);
/** They can come before anybody serves them. */
const NEVER = /^(container|volume|_?cauldron.*|command|javascript|vscode-remote|vscode-managed-remote-resource)$/i;
/** Some addresses have another one in their query, which VS Code then opens. */
const NEVER_INSIDE = /\b(container|volume|vscode-userdata|_?cauldron[\w-]*)["']?\s*[:,]/i;
const OURS = /^_?cauldron\b/i;
/** Settings that somebody makes for all projects, and that start nothing: how the editor looks and behaves. */
const FOR_ALL = /^(\[.+\]$|(editor|diffEditor|workbench|window|explorer|breadcrumbs|outline|problems|scm|notebook|search|zenMode|screencastMode|accessibility|emmet|files)\.)/;

/** Without the quotes of an address, also if it is in the query of another one. */
function unquoted(text: string): string {
	for (let i = 0; i < 5 && text.includes('%'); i++) {
		const next = text.replace(/%([0-7][0-9a-f])/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
		if (next === text) {
			break;
		}
		text = next;
	}
	return text;
}

/** On one line, so that nobody can add lines that look like ours. */
const short = (text: string, length: number): string => {
	const line = text.replace(/[\p{C}\p{Z}]+/gu, ' ').trim();
	return line.length > length ? `${line.slice(0, length)}…` : line;
};

const INSTALL = 'workbench.extensions.installExtension';

/** With a version or without. */
const isIdOfExtension = (value: unknown): boolean => typeof value === 'string' && /^[\w-]+\.[\w-][\w.-]*(@[\w.+-]+)?$/.test(value);

const QUOTATION_MARKS = /[\p{Quotation_Mark}`´′″ʺˮ❛-❠]/gu;
/** The words of an extension between quotation marks of ours, which none of theirs can end. */
export const quoted = (text: string, length: number): string => short(text.replace(QUOTATION_MARKS, "'"), length);
/** The name of an extension. Anybody can choose one, so it cannot have what looks like an ID behind it. */
export const nameFrom = (text: string): string => short(text.replace(QUOTATION_MARKS, '').replace(/[\p{Ps}\p{Pe}]/gu, ''), 60);

/** How an extension asks for a login: see `AuthenticationGetSessionOptions` in VS Code's API. */
interface SignIn { createIfNone?: unknown; forceNewSession?: unknown; silent?: unknown }

export class Refused extends Error {
	override readonly name = 'NoPermissions';
}

/** Who is in the extension host of this connection. VS Code's main side has decided that, and not the host. */
export interface Members {
	has(id: string): boolean;
	all(): string[];
	/** For people: its name, and its ID. */
	nameOf(id: string): string;
	/** Those that VS Code brings along and that run here instead of ours: see builtIns.ts. */
	builtIns(): readonly Pick<IExtensionDescription, 'activationEvents'>[];
}

type Replacer = (services: IInstantiationService, by: string, name: string, source: URI) => Promise<void>;
let replaceExtension: Replacer | undefined;
/** For replacing.ts, which needs more of VS Code than this. */
export const setReplacer = (replace: Replacer): void => void (replaceExtension = replace);

export class Reach extends Disposable {

	private readonly schemes = new Set<string>();
	/** VS Code tells about a new terminal before it has it in its list. */
	private readonly newTerminals = new Map<number, ITerminalInstance>();
	/** Terminals of the project that have ended. Whoever still holds one may call it: as in VS Code, nothing happens. */
	private readonly endedTerminals = new Set<number>();
	/** What waits until the container of a terminal is known. */
	private readonly waiting = new Map<number, (() => void)[]>();

	constructor(
		private readonly members: Members,
		@IFileService private readonly fileService: IFileService,
		@ITextModelService private readonly textModelService: ITextModelService,
		@ITerminalService private readonly terminalService: ITerminalService,
		@IEditorService private readonly editorService: IEditorService,
		@IWorkspaceContextService private readonly contextService: IWorkspaceContextService,
		@IUserDataProfilesService private readonly profilesService: IUserDataProfilesService,
		@IWorkbenchEnvironmentService private readonly environmentService: IWorkbenchEnvironmentService,
		@ICommandService private readonly commandService: ICommandService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@ICodeEditorService private readonly codeEditorService: ICodeEditorService,
		@IAuthenticationService private readonly authenticationService: IAuthenticationService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super();
		this._register(terminalService.onDidCreateInstance(instance => {
			this.newTerminals.set(instance.instanceId, instance);
			instance.onDisposed(() => {
				if (this.isInProject(instance)) {
					this.endedTerminals.add(instance.instanceId);
				}
				this.newTerminals.delete(instance.instanceId);
			});
		}));
	}

	isMember(id: unknown): boolean {
		return typeof id === 'string' && this.members.has(id);
	}

	ofExtension(id: unknown): void {
		const name = typeof id === 'string' ? id : (id as ExtensionIdentifier | undefined)?.value;
		if (typeof name !== 'string' || !this.members.has(name)) {
			throw new Refused(`${name} is not an extension of this host`);
		}
	}

	/** Nobody can say which extension this message is from, so it may not have a text that somebody has chosen. */
	folders(folders: unknown): void {
		if (!areFolders(folders)) {
			throw new Refused('These are no folders for the data of extensions');
		}
	}

	newName(name: unknown): void {
		if (typeof name !== 'string' || OURS.test(name)) {
			throw new Refused(`The name ${name} belongs to Cauldron`);
		}
	}

	newScheme(scheme: unknown): void {
		if (typeof scheme !== 'string' || NEVER.test(scheme) || (SCHEMES.has(scheme) && !this.isOfBuiltIn(scheme)) || this.fileService.hasProvider(URI.from({ scheme, path: '/' }))) {
			throw new Refused(`The scheme ${scheme} belongs to somebody else`);
		}
		this.schemes.add(scheme);
	}

	/** One of these serves it. Then ours, which does so too, does not run. */
	private isOfBuiltIn(scheme: string): boolean {
		return this.members.builtIns().some(({ activationEvents }) => activationEvents?.includes(`onFileSystem:${scheme}`));
	}

	/** The history of a file. Only VS Code's own have an API for it, and one of its histories is not from an extension. */
	history(id: unknown): void {
		if (typeof id !== 'string' || id.startsWith('timeline.') || !this.members.builtIns().length) {
			throw new Refused(`An installed extension cannot offer the history ${id}`);
		}
	}

	/** Whether an extension may read, change or show what is there. */
	hasAddress(address: UriComponents): boolean {
		const { scheme, query } = address;
		if (query && !/^https?$/.test(scheme) && NEVER_INSIDE.test(unquoted(query))) {
			return false;
		}
		if (SCHEMES.has(scheme) || this.schemes.has(scheme)) {
			return true;
		}
		const uri = URI.revive(address)!;
		// `volume:/mine/../yours` begins with the right folder and ends in another one.
		if (/(^|\/)\.\.?(\/|$)/.test(uri.path)) {
			return false;
		}
		if (scheme === 'vscode-userdata' || scheme === 'vscode-log') {
			return this.isOwnStorage(uri);
		}
		// Somebody has opened this folder in the window. An extension cannot add one that it does not have already.
		if (this.contextService.getWorkspace().folders.some(folder => extUri.isEqualOrParent(uri, folder.uri))) {
			return true;
		}
		// Many extensions give things an address that nobody can open, to know them again.
		return !NEVER.test(scheme) && !this.fileService.hasProvider(uri) && !this.textModelService.canHandleResource(uri);
	}

	address(address: UriComponents): void {
		if (!this.hasAddress(address)) {
			throw new Refused(`${URI.revive(address)!.toString()} is not in the environment`);
		}
	}

	/** VS Code gives each extension two folders, and one for the messages of its host. Those of one publisher also share folders. */
	private isOwnStorage(uri: URI): boolean {
		if (extUri.isEqualOrParent(uri, logsOfInstalled(this.environmentService))) {
			return true;
		}
		const ofProject = extUri.joinPath(this.environmentService.workspaceStorageHome, this.contextService.getWorkspace().id);
		// The host makes this folder before it gives an extension its own in there.
		if (extUri.isEqual(uri, ofProject) || extUri.isEqual(uri, extUri.joinPath(ofProject, 'meta.json'))) {
			return true;
		}
		return [this.profilesService.defaultProfile.globalStorageHome, ofProject].some(home => {
			const [id] = extUri.relativePath(home, uri)?.split('/') ?? [];
			return !!id && (this.members.has(id) || !id.includes('.'));
		});
	}

	/** The page fetches this, and it may use its own server and ports of this PC. The worker may not, so it cannot ask for it either. */
	download(from: UriComponents): void {
		const { scheme, authority } = URI.revive(from)!;
		const host = authority.replace(/^.*@/, '').replace(/:\d*$/, '');
		if (/^https?$/i.test(scheme) && (!/\.[a-z][\w-]*$/i.test(host) || /(^|\.)(localhost|local|internal)$/i.test(host))) {
			throw new Refused(`${authority} is not a server on the internet`);
		}
	}

	/** An address can also be in a text. This finds those of places that somebody serves. */
	text(text: unknown): void {
		const scheme = typeof text === 'string' ? /^([a-z][\w+.-]*):/i.exec(text)?.[1] : undefined;
		if (scheme && (NEVER.test(scheme) || this.fileService.hasProvider(URI.from({ scheme, path: '/' })))) {
			this.address(URI.parse(text as string));
		}
	}

	/** Without a project, the first terminal is Cauldron's own, and it has the way to the engine. */
	private get hasProject(): boolean {
		return !!programsOfPage()?.profiles[0]?.takesSettings;
	}

	private terminalOf(id: number): ITerminalInstance | undefined {
		return this.terminalService.getInstanceFromId(id) ?? this.newTerminals.get(id);
	}

	isHere(id: number): boolean {
		const instance = this.terminalOf(id);
		return !!instance && this.isInProject(instance);
	}

	/** Without a program of its own, a terminal gets the person's default. Only when it starts, it has a container. */
	isUndecided(id: number): boolean {
		const { executable, customPtyImplementation, attachPersistentProcess } = this.terminalOf(id)?.shellLaunchConfig ?? { executable: 'none' };
		return this.waiting.has(id) || !executable && !customPtyImplementation && !attachPersistentProcess;
	}

	/** Runs all that waits for a terminal at once and in its order, so that no later news comes before it. */
	whenDecided(id: number, tell: () => void): void {
		const others = this.waiting.get(id);
		if (others) {
			others.push(tell);
			return;
		}
		const all = [tell];
		this.waiting.set(id, all);
		const tellAll = () => {
			if (this.waiting.delete(id)) {
				all.forEach(one => one());
			}
		};
		const instance = this.terminalOf(id);
		void instance?.processReady.then(tellAll);
		instance?.onDisposed(tellAll);
	}

	/** What VS Code tells as the active terminal. */
	get activeTerminal(): number | null {
		return this.terminalService.activeInstance?.instanceId ?? null;
	}

	private isInProject({ shellLaunchConfig: { executable, customPtyImplementation, attachPersistentProcess } }: ITerminalInstance): boolean {
		if (customPtyImplementation) {
			return true;
		}
		return this.hasProject && !attachPersistentProcess && !!executable && (!executable.startsWith('profile:') || /^profile:here(\/|$)/.test(executable));
	}

	/** A host knows the terminals that it has made by a text, and all others by their number. */
	terminal(id: unknown): void {
		if (typeof id === 'number' && !this.isHere(id) && !this.endedTerminals.has(id)) {
			throw new Refused('This terminal is not in the environment');
		}
	}

	/** VS Code would wait five seconds for somebody who offers it, and then nobody knows any more who has asked. */
	offersSignIn(provider: unknown): boolean {
		return this.authenticationService.declaredProviders.some(({ id }) => id === provider) || this.authenticationService.isAuthenticationProviderRegistered(String(provider));
	}

	/**
	 * A login for an extension. VS Code asks the person with the name and the words that a message brings. A stranger wrote
	 * these, so here is what the page knows itself: the ID, since anybody can choose a name, and who can get the login.
	 */
	signIn(provider: unknown, scopes: unknown, id: unknown, options: SignIn = {}): 'ignore' | unknown[] {
		this.ofExtension(id);
		const name = this.members.nameOf(id as string);
		const wants = options?.createIfNone || options?.forceNewSession;
		if (!this.offersSignIn(provider)) {
			// VS Code would wait and then fail. Whoever wants to sign in now hears why nothing happens.
			if (!wants) {
				return 'ignore';
			}
			const service = /^[\w.-]{1,40}$/.test(String(provider)) ? String(provider) : localize('another service', "another service");
			this.notificationService.info(localize('no sign-in for extensions', "'{0}' needs a login with '{1}', which Cauldron does not support for extensions yet.", name, service));
			throw new Refused(`Nobody here offers a login for ${service}`);
		}
		if (!wants) {
			// Otherwise, VS Code puts it into the menu of accounts, where one click signs in without a question.
			return [provider, scopes, id, name, { ...options, silent: true }];
		}
		const [warning, words] = [localize('who gets the login', "This and all other installed extensions can read this login, and do everything that it allows."), (wants as { detail?: unknown }).detail];
		const detail = typeof words === 'string' && words ? `${warning}\n\n${localize('words of the extension', "The extension says: \"{0}\"", quoted(words, 300))}` : warning;
		const asked = { ...(typeof wants === 'object' ? wants : {}), detail };
		return [provider, scopes, id, name, options.forceNewSession ? { ...options, forceNewSession: asked } : { ...options, createIfNone: asked }];
	}

	/** Those that an extension wants to give to terminals. */
	variables(id: string): 'ignore' | undefined {
		this.ofExtension(id);
		return mayChangeTerminals(id) ? undefined : 'ignore';
	}

	launch({ shellPath, isExtensionCustomPtyTerminal, isRemoteResolverTerminal, location }: { shellPath?: string; isExtensionCustomPtyTerminal?: boolean; isRemoteResolverTerminal?: boolean; location?: unknown }): void {
		if (isRemoteResolverTerminal) {
			throw new Refused('Only VS Code makes such terminals');
		}
		this.terminal((location as { parentTerminal?: unknown } | undefined)?.parentTerminal);
		if (isExtensionCustomPtyTerminal) {
			return;
		}
		if (!this.hasProject) {
			throw new Refused('This window has no environment in which a program could run');
		}
		if (shellPath !== undefined && (typeof shellPath !== 'string' || (shellPath.startsWith('profile:') && !/^profile:here(\/|$)/.test(shellPath)))) {
			throw new Refused('A program can only run in the container of the environment');
		}
	}

	/** What the person sees right now, if a command works with that. */
	private get isActiveEditorInReach(): boolean {
		const resource = EditorResourceAccessor.getOriginalUri(this.editorService.activeEditor, { supportSideBySide: SideBySideEditor.BOTH });
		const all = URI.isUri(resource) ? [resource] : [resource?.primary, resource?.secondary];
		return all.every(uri => !uri || this.hasAddress(uri));
	}

	/** Whether somebody works with a file that is not in the project. The keyboard says more than the active editor. */
	get isElsewhere(): boolean {
		const uri = this.codeEditorService.getFocusedCodeEditor()?.getModel()?.uri;
		return uri ? !this.hasAddress(uri) : !this.isActiveEditorInReach;
	}

	private get isActiveTerminalInReach(): boolean {
		const { activeInstance } = this.terminalService;
		return !activeInstance || this.isInProject(activeInstance);
	}

	private mayRun(right: Right, byPerson: boolean): boolean {
		switch (right) {
			case 'always': return true;
			case 'editor': return this.isActiveEditorInReach;
			case 'terminal': return this.isActiveTerminalInReach;
			case 'here': return this.isActiveEditorInReach && this.isActiveTerminalInReach;
			case 'person': return byPerson;
			case 'never': return false;
		}
	}

	/** An extension can install others, and that stays possible without the wish to switch on what a person has switched off. */
	dropEnable(id: unknown, args: unknown): void {
		const options = id === INSTALL && Array.isArray(args) ? args[1] : undefined;
		if (options && typeof options === 'object') {
			delete options.enable;
		}
	}

	command(id: unknown, args: unknown = [], byPerson = false): void {
		if (typeof id !== 'string' || !Array.isArray(args)) {
			throw new Refused('This is not a command');
		}
		const right = rightFor(id);
		if (!this.mayRun(right, byPerson)) {
			const reason = { person: ' without a click', editor: ' in an editor of another environment', terminal: ' in a terminal of another environment', here: ' while something of another environment is active' }[right as string] ?? '';
			throw new Refused(`An installed extension cannot run the command ${id}${reason}`);
		}
		this.values(args);
		if (/^_?setContext$/.test(id)) {
			this.newName(args[0]);
		}
		// VS Code also takes the address of a file, which nobody has checked, and can switch on what somebody has switched off.
		if (id === INSTALL && !(isIdOfExtension(args[0]) && !(args[1] as { enable?: unknown } | null | undefined)?.enable)) {
			throw new Refused('An installed extension can only install others by their IDs, from the store');
		}
		if (id === 'runCommands') {
			for (const one of (args[0] as { commands?: unknown[] } | undefined)?.commands ?? []) {
				const { command, args: its } = typeof one === 'string' ? { command: one, args: undefined } : one as { command: unknown; args?: unknown };
				// The first of them could change what is active for the second.
				if (typeof command !== 'string' || rightFor(command) !== 'always') {
					throw new Refused(`An installed extension cannot run ${command} together with others`);
				}
				if (this.isPage(command, Array.isArray(its) ? its : [its])) {
					throw new Refused('An installed extension cannot open a page together with other commands');
				}
				this.command(command, its === undefined ? [] : Array.isArray(its) ? its : [its]);
			}
		}
	}

	private isPage(id: unknown, args: unknown[]): boolean {
		return /^(vscode\.|_workbench\.)open$/.test(String(id)) && !!pageIn(args[0]);
	}

	/** These commands open files, and pages as well. */
	pageOf(id: unknown, args: unknown[]): Promise<boolean> | undefined {
		return this.isPage(id, args) ? this.page(args[0]) : undefined;
	}

	/** Opens it, if it is a page. VS Code sends an address with the text that it was made from, which can be more exact. */
	page(address: unknown, text?: unknown): Promise<boolean> | undefined {
		const [page, exact] = [pageIn(address), pageIn(text)];
		if (!page) {
			return undefined;
		}
		const isSame = exact && URI.parse(exact).toString() === URI.parse(page).toString();
		return pagesOf(this.instantiationService).open(isSame ? exact : page);
	}

	/** An extension has downloaded a package that it wants to run instead of itself. A person decides that. */
	async replace(source: unknown, by: unknown): Promise<void> {
		this.ofExtension(by);
		const { scheme } = (source ?? {}) as Partial<UriComponents>;
		if (typeof scheme === 'string') {
			this.address(source as UriComponents);
		}
		// Of the container, or of the folder of the project. The page would also read an address on the web.
		if (scheme !== 'file' && !this.contextService.getWorkspaceFolder(URI.revive(source as UriComponents) ?? URI.file('/'))) {
			throw new Refused('An installed extension can only replace itself with a file of its environment');
		}
		await replaceExtension?.(this.instantiationService, by as string, this.members.nameOf(by as string), URI.revive(source as UriComponents));
	}

	/** Runs it too, if the right depends on what is active, or on whose command it is. VS Code itself waits first, and that can change meanwhile. */
	run(id: string, args: unknown[], byPerson = false): Promise<unknown> {
		this.dropEnable(id, args);
		this.command(id, args, byPerson);
		const command = CommandsRegistry.getCommand(id);
		if (!command || (rightFor(id) === 'always' && !canChange(id))) {
			return this.commandService.executeCommand(id, ...args);
		}
		return Promise.resolve(this.instantiationService.invokeFunction(command.handler, ...args.map(arg => revive(arg))));
	}

	/** Every text of a command's arguments can be an address, a shell, or another command. */
	private values(value: unknown): void {
		if (typeof value === 'string') {
			if (value.startsWith('profile:')) {
				this.launch({ shellPath: value });
			}
			this.text(value);
		} else if (value && typeof value === 'object' && !URI.isUri(value)) {
			Object.values(value).forEach(one => this.values(one));
		}
	}

	/** Settings for all projects would start a program in another one, for example with the shell of its terminals. */
	setting(target: unknown, key: unknown): void {
		if (target === null || target === undefined || target === ConfigurationTarget.WORKSPACE || target === ConfigurationTarget.WORKSPACE_FOLDER || target === ConfigurationTarget.MEMORY) {
			return;
		}
		const property = Registry.as<IConfigurationRegistry>(Extensions.Configuration).getConfigurationProperties()[String(key)];
		const source = property?.source;
		const isItsOwn = typeof source === 'object' && this.members.has(source.id);
		const isHarmless = FOR_ALL.test(String(key)) && !property?.restricted;
		if (!isItsOwn && !isHarmless) {
			throw new Refused(`An installed extension can only change ${key} for the environment, and not for all`);
		}
	}
}
