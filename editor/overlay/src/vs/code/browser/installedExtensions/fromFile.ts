// "Install from VSIX": an extension from a file, and not from the store. Nobody has checked such a file, so a person sees
// what it says of itself and where it comes from before it is installed. Only people can begin this: rights.ts refuses the
// commands to extensions.

import { CancellationToken } from '../../../base/common/cancellation.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { basename } from '../../../base/common/resources.js';
import * as semver from '../../../base/common/semver/semver.js';
import { URI } from '../../../base/common/uri.js';
import { localize, localize2 } from '../../../nls.js';
import { MenuId, MenuRegistry } from '../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../platform/contextkey/common/contextkey.js';
import { IDialogService, IFileDialogService } from '../../../platform/dialogs/common/dialogs.js';
import { EXTENSION_IDENTIFIER_REGEX, IExtensionGalleryService, IGalleryExtension, IGlobalExtensionEnablementService, ILocalExtension } from '../../../platform/extensionManagement/common/extensionManagement.js';
import { areSameExtensions } from '../../../platform/extensionManagement/common/extensionManagementUtil.js';
import { validateExtensionManifest } from '../../../platform/extensions/common/extensionValidator.js';
import { IExtensionManifest } from '../../../platform/extensions/common/extensions.js';
import { IFileService } from '../../../platform/files/common/files.js';
import { IInstantiationService, ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
import { ILogService } from '../../../platform/log/common/log.js';
import { INotificationService, Severity } from '../../../platform/notification/common/notification.js';
import { IProductService } from '../../../platform/product/common/productService.js';
import { IProgressService, ProgressLocation } from '../../../platform/progress/common/progress.js';
import { IQuickInputService } from '../../../platform/quickinput/common/quickInput.js';
import { ISecretStorageService } from '../../../platform/secrets/common/secrets.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../platform/storage/common/storage.js';
import { IWorkspaceContextService } from '../../../platform/workspace/common/workspace.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { ResourceContextKey } from '../../../workbench/common/contextkeys.js';
import { ExtensionRuntimeActionType, IExtension, IExtensionsWorkbenchService, INSTALL_EXTENSION_FROM_VSIX_COMMAND_ID, SELECT_INSTALL_VSIX_EXTENSION_COMMAND_ID, VIEWLET_ID } from '../../../workbench/contrib/extensions/common/extensions.js';
import { IAuthenticationAccessService } from '../../../workbench/services/authentication/browser/authenticationAccessService.js';
import { IAuthenticationService } from '../../../workbench/services/authentication/common/authentication.js';
import { EnablementState, IExtensionManagementServerService, IWorkbenchExtensionEnablementService } from '../../../workbench/services/extensionManagement/common/extensionManagement.js';
import { FILE_SCHEME, fileAt, pathOf } from './fileAddress.js';
import { FilesOfFiles } from './filesOfFiles.js';
import { openInPage, PackInPage, TooLarge } from './pack.js';
import { keepFile } from './packs.js';
import { nameFrom, quoted } from './reach.js';

const MOST_BYTES = 500 * 2 ** 20;
const MOST_MANIFEST = 5 * 2 ** 20;
/** Nobody reads the names of more. */
const MOST_BROUGHT = 50;
const PLATFORMS = ['universal', 'undefined', 'web', 'linux-arm64', 'alpine-arm64'];

/** These IDs belong to what comes with the page, whether it is there or not. */
const IS_OURS = /^(cauldron|vscode)\./i;

/** For people, unlike the errors of the archive's reader. */
class Refusal extends Error { }

/** What somebody has read, checked and seen is what gets installed: nothing reads the file a second time. */
export interface Candidate {
	file: Blob;
	hash: string;
	fileName: string;
	manifest: IExtensionManifest;
	id: string;
	/** What people see of it, without tricks in it. */
	name: string;
	/** Undefined if it comes from the person's own computer. */
	project?: string;
	/** What it needs or brings from the store, and what those need, as far as it is not there yet. */
	brought: IGalleryExtension[];
	notInStore: string[];
}

export class FromFile {

	constructor(
		@IAuthenticationAccessService private readonly authenticationAccessService: IAuthenticationAccessService,
		@IAuthenticationService private readonly authenticationService: IAuthenticationService,
		@IDialogService private readonly dialogService: IDialogService,
		@IFileService private readonly fileService: IFileService,
		@IExtensionGalleryService private readonly galleryService: IExtensionGalleryService,
		@IExtensionManagementServerService private readonly serverService: IExtensionManagementServerService,
		@IExtensionsWorkbenchService private readonly extensionsWorkbenchService: IExtensionsWorkbenchService,
		@IGlobalExtensionEnablementService private readonly globalEnablementService: IGlobalExtensionEnablementService,
		@ILogService private readonly logService: ILogService,
		@INotificationService private readonly notificationService: INotificationService,
		@IProductService private readonly productService: IProductService,
		@IProgressService private readonly progressService: IProgressService,
		@ISecretStorageService private readonly secretStorageService: ISecretStorageService,
		@IStorageService private readonly storageService: IStorageService,
		@IWorkbenchExtensionEnablementService private readonly enablementService: IWorkbenchExtensionEnablementService,
		@IWorkspaceContextService private readonly contextService: IWorkspaceContextService,
	) { }

	/** A `File` comes from the person's own computer, and an address from the container of the project. */
	async install(sources: readonly (File | URI)[]): Promise<void> {
		for (const source of sources) {
			const fileName = quoted(source instanceof File ? source.name : basename(source), 80);
			try {
				const candidate = await this.read(source, fileName);
				const isForAll = await this.ask(candidate);
				if (isForAll !== undefined) {
					await this.add(candidate, isForAll);
				}
			} catch (error) {
				this.logService.error(`${fileName}:`, error);
				this.notificationService.error(localize('file not installed', "'{0}' is not installed. {1}", fileName, sentenceFor(error)));
			}
		}
	}

	async read(source: File | URI, fileName: string): Promise<Candidate> {
		const size = source instanceof File ? source.size : (await this.fileService.stat(source)).size;
		if (size > MOST_BYTES) {
			throw new Refusal(localize('file too large', "It has {0} MB, the limit is {1} MB.", Math.round(size / 2 ** 20), MOST_BYTES / 2 ** 20));
		}
		const data = source instanceof File ? await source.arrayBuffer() : (await this.fileService.readFile(source, { limits: { size: MOST_BYTES } })).value.buffer as Uint8Array<ArrayBuffer>;
		const file = new Blob([data]);
		const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), byte => byte.toString(16).padStart(2, '0')).join('');
		const pack = await openInPage(file);
		const manifest = await this.manifestOf(pack);
		const id = `${manifest.publisher}.${manifest.name}`;
		await this.refuse(id, await pack.platform());
		const project = source instanceof File ? undefined : this.contextService.getWorkspaceFolder(source)?.name ?? this.contextService.getWorkspace().folders[0]?.name ?? '';
		return { file, hash, fileName, manifest, id, name: nameFrom(await nameOf(manifest, pack)) || manifest.name, project, ...await this.broughtBy(id, manifest) };
	}

	private async manifestOf(pack: PackInPage): Promise<IExtensionManifest> {
		if (!pack.files.has('package.json')) {
			throw new Refusal(localize('no extension', "Not an extension: it has no package.json."));
		}
		if (pack.files.get('package.json')!.size > MOST_MANIFEST) {
			throw new TooLarge('package.json');
		}
		const manifest = parsed(await pack.read('package.json')) as unknown as IExtensionManifest;
		const { publisher, name, version } = manifest;
		if (typeof publisher !== 'string' || typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/i.test(publisher) || !/^[a-z0-9][\w.-]*$/i.test(name) || !semver.valid(version)) {
			throw new Refusal(localize('no names', "Not an extension: its package.json has no valid publisher, name and version."));
		}
		const [problem] = validateExtensionManifest(this.productService.version, this.productService.date, URI.from({ scheme: FILE_SCHEME, path: '/' }), manifest, false).filter(([severity]) => severity === Severity.Error);
		if (problem) {
			throw new Refusal(problem[1]);
		}
		return manifest;
	}

	private async refuse(id: string, platform: string | undefined): Promise<void> {
		const isOurs = IS_OURS.test(id) || (await this.extensionsWorkbenchService.queryLocal()).some(one => one.isBuiltin && areSameExtensions(one.identifier, { id }));
		if (isOurs) {
			throw new Refusal(localize('id is taken', "Cauldron brings '{0}' itself.", id));
		}
		if (platform && !PLATFORMS.includes(platform)) {
			throw new Refusal(localize('other platform', "It is made for {0}, and the containers here need linux-arm64.", quoted(platform, 30)));
		}
	}

	/** Whether it is for all projects. Undefined if somebody does not want it. */
	private async ask({ manifest, id, name, fileName, project, brought, notInStore }: Candidate): Promise<boolean | undefined> {
		const old = this.extensionsWorkbenchService.local.find(({ identifier }) => areSameExtensions(identifier, { id }));
		const detail = [
			project === undefined ? localize('from this computer', "File: {0}, from this computer", fileName)
				: localize('from the project', "File: {0}, from the environment '{1}'", fileName, quoted(project, 60)),
			localize('what it says', "{0}, version {1}, by {2}: nobody has checked this. It can read and change your environments, and start programs in their containers.", id, manifest.version, manifest.publisher),
			old && localize('takes the place', "Replaces '{0}' {1} from {2} in all environments, and gets its settings and logins.", nameFrom(old.displayName), old.version, isFromFile(old) ? localize('another file', "another file") : localize('the store', "Open VSX")),
			!old && await this.hasKept(id) && localize('was here before', "Gets the settings and logins of an earlier extension with the same ID."),
			brought.length > 0 && localize('brings others', "Also installs from Open VSX: {0}", brought.map(({ identifier }) => identifier.id).join(', ')),
			notInStore.length > 0 && localize('others are missing', "Not in Open VSX for these containers: {0}", notInStore.join(', ')),
		].filter(line => !!line).join('\n\n');
		const message = localize('install from file?', "Install '{0}' from a file?", name);
		const everywhere = project === undefined ? localize({ key: 'install it', comment: ['&& denotes a mnemonic'] }, "&&Install") : localize({ key: 'in all projects', comment: ['&& denotes a mnemonic'] }, "In &&All Environments");
		const { result } = await this.dialogService.prompt<boolean>({
			type: Severity.Warning,
			message,
			detail,
			buttons: [
				...project === undefined ? [] : [{ label: localize({ key: 'only in this project', comment: ['&& denotes a mnemonic'] }, "Only in &&This Environment"), run: () => false }],
				{ label: everywhere, run: () => true },
			],
			cancelButton: true,
		});
		return result;
	}

	private get server() {
		return this.serverService.webExtensionManagementServer!.extensionManagementService;
	}

	/** All of them have to be known before the question, because each gets installed by itself afterwards. */
	private async broughtBy(id: string, manifest: IExtensionManifest): Promise<Pick<Candidate, 'brought' | 'notInStore'>> {
		const [brought, notInStore] = [[] as IGalleryExtension[], [] as string[]];
		const seen = new Set([id.toLowerCase()]);
		// VS Code installs another one in the place of some, and that one has to be in the question.
		const { deprecated } = await this.server.getExtensionsControlManifest();
		const now = (id: string) => {
			const other = deprecated[id.toLowerCase()]?.extension;
			return other?.autoMigrate ? other.id : id;
		};
		let ids = idsIn(manifest.extensionDependencies, manifest.extensionPack);
		while (ids.length) {
			// Nobody asks the store for what Cauldron brings.
			const next = ids.map(now).filter(one => !seen.has(one.toLowerCase()) && !!seen.add(one.toLowerCase()) && !IS_OURS.test(one) && !this.extensionsWorkbenchService.local.some(({ identifier }) => areSameExtensions(identifier, { id: one })));
			if (brought.length + notInStore.length + next.length > MOST_BROUGHT) {
				throw new Refusal(localize('brings too many', "It brings more than {0} other extensions.", MOST_BROUGHT));
			}
			const found = next.length ? await this.galleryService.getExtensions(next.map(id => ({ id })), { compatible: true, targetPlatform: await this.server.getTargetPlatform() }, CancellationToken.None) : [];
			brought.push(...found);
			notInStore.push(...next.filter(one => !found.some(({ identifier }) => areSameExtensions(identifier, { id: one }))));
			ids = found.flatMap(({ properties }) => idsIn(properties.dependencies, properties.extensionPack));
		}
		return { brought, notInStore };
	}

	/** What an extension keeps, its secrets and its logins can stay when somebody removes it. A file can write the ID in other letters. */
	private async hasKept(id: string): Promise<boolean> {
		const isIt = (other: unknown) => typeof other === 'string' && areSameExtensions({ id: other }, { id });
		const secrets = await this.secretStorageService.keys?.();
		if (!secrets || this.storageService.keys(StorageScope.PROFILE, StorageTarget.MACHINE).some(isIt) || secrets.some(key => isIt(parsedText(key).extensionId))) {
			return true;
		}
		for (const provider of this.authenticationService.getProviderIds()) {
			const accounts = await this.authenticationService.getAccounts(provider).catch(() => []);
			if (accounts.some(({ label }) => this.authenticationAccessService.readAllowedExtensions(provider, label).some(one => isIt(one.id) && one.allowed !== false))) {
				return true;
			}
		}
		return false;
	}

	/**
	 * Installs what comes along, each one by itself, so that nothing is there that the question has not named. Then `install`
	 * does the rest, and adds an extension with the ID `own` if there is one.
	 */
	async bring({ name, brought }: Candidate, isForAll: boolean, install: () => Promise<ILocalExtension | void>, own?: string): Promise<void> {
		const isOff = (id: string) => this.globalEnablementService.getDisabledExtensions().some(one => areSameExtensions(one, { id }));
		const turnedOff = isForAll ? [] : [...brought.map(({ identifier }) => identifier.id), ...own ? [own] : []].filter(id => !isOff(id));
		await this.progressService.withProgress({ location: ProgressLocation.Notification, title: localize('installing it', "Installing '{0}'...", name) }, async () => {
			// All windows start an extension as soon as it is there, so it has to be off before.
			await Promise.all(turnedOff.map(id => this.globalEnablementService.disableExtension({ id })));
			const added: ILocalExtension[] = [];
			try {
				for (const one of brought) {
					// An update by itself could bring something new, and that would run in all projects.
					added.push(await this.server.installFromGallery(one, { donotIncludePackAndDependencies: true, pinned: !isForAll }));
				}
				const local = await install();
				await this.enablementService.setEnablement([...added, ...local ? [local] : []], isForAll ? EnablementState.EnabledGlobally : EnablementState.EnabledWorkspace);
			} catch (error) {
				await Promise.allSettled(added.map(one => this.server.uninstall(one)));
				await Promise.all(turnedOff.map(id => this.globalEnablementService.enableExtension({ id })));
				throw error;
			}
		});
	}

	private async add(candidate: Candidate, isForAll: boolean): Promise<void> {
		const { file, hash, id, name, manifest } = candidate;
		const identifier = { id };
		await keepFile(hash, file);
		await this.bring(candidate, isForAll, () => this.server.install(URI.from({ scheme: FILE_SCHEME, path: pathOf(hash, id, manifest.version) }), { donotIncludePackAndDependencies: true }), id);
		const extension = (await this.extensionsWorkbenchService.queryLocal()).find(one => areSameExtensions(one.identifier, identifier));
		const message = isForAll ? localize('it is installed', "'{0}' is installed.", name) : localize('it is installed here', "'{0}' is installed in this environment.", name);
		const needsRestart = extension?.runtimeState?.action === ExtensionRuntimeActionType.RestartExtensions;
		this.notificationService.prompt(Severity.Info, message, [
			...needsRestart ? [{ label: localize('restart the extensions', "Restart Extensions"), run: () => this.extensionsWorkbenchService.updateRunningExtensions() }] : [],
			...extension ? [{ label: localize('show it', "Show Extension"), run: () => this.extensionsWorkbenchService.open(extension) }] : [],
		]);
	}
}

/** A file can name anything there, and only an ID can be in the store. */
const idsIn = (...lists: unknown[]): string[] => lists.flat().filter((id): id is string => typeof id === 'string' && EXTENSION_IDENTIFIER_REGEX.test(id));

const isFromFile = ({ local }: IExtension): boolean => !!local && !!fileAt(local.location);

function sentenceFor(error: Error): string {
	if (error instanceof Refusal) {
		return error.message;
	}
	if (error instanceof TooLarge) {
		return localize('too much in it', "It is too large: the limits are 50,000 files and 2 GB.");
	}
	if (error.name === 'QuotaExceededError') {
		return localize('no room', "This browser has no room for it.");
	}
	// The reader's errors, those of its numbers, and those of the browser when it unpacks.
	if (/archive/.test(error.message) || error instanceof RangeError || error instanceof TypeError || error instanceof SyntaxError) {
		return localize('damaged', "The file is damaged, or it is no extension.");
	}
	return error.message;
}

function parsedText(text: string): Record<string, unknown> {
	try {
		return JSON.parse(text) ?? {};
	} catch {
		return {};
	}
}

function parsed(data: Uint8Array | undefined): Record<string, unknown> {
	const value = JSON.parse(new TextDecoder().decode(data));
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new SyntaxError('This is no object');
	}
	return value;
}

/** Many extensions have their name in another file, and `%displayName%` in its place. */
async function nameOf({ name, displayName }: IExtensionManifest, pack: PackInPage): Promise<string> {
	const [, key] = /^%(.+)%$/.exec(String(displayName ?? '')) ?? [];
	const texts = key && (pack.files.get('package.nls.json')?.size ?? Infinity) <= MOST_MANIFEST ? await pack.read('package.nls.json').then(parsed, () => undefined) : undefined;
	const text = key ? (texts?.[key] as { message?: unknown } | undefined)?.message ?? texts?.[key] : displayName;
	return typeof text === 'string' ? text : name;
}

/** The browser's own dialog. It only opens after a click or a key. */
function filesOfThisComputer(): Promise<File[]> {
	const input = Object.assign(document.createElement('input'), { type: 'file', accept: '.vsix', multiple: true });
	return new Promise(done => {
		input.addEventListener('change', () => done([...input.files ?? []]));
		input.addEventListener('cancel', () => done([]));
		input.click();
	});
}

// VS Code's own commands call these two: see patch 36. Theirs want a server.
export async function chooseFiles(accessor: ServicesAccessor): Promise<void> {
	const [instantiation, fileDialogs, quickInput] = [accessor.get(IInstantiationService), accessor.get(IFileDialogService), accessor.get(IQuickInputService)];
	const [folder] = accessor.get(IWorkspaceContextService).getWorkspace().folders;
	const fromProject = folder && { label: localize('from project', "From the Environment '{0}'...", folder.name), description: localize('its files', "a file in its folder") };
	const choice = fromProject && await quickInput.pick([{ label: localize('from computer', "From This Computer...") }, fromProject], { placeHolder: localize('where is the file', "Where is the .vsix file?") });
	if (fromProject && !choice) {
		return;
	}
	const files = choice && choice === fromProject
		? await fileDialogs.showOpenDialog({ title: localize('install from vsix', "Install from VSIX"), defaultUri: folder.uri, filters: [{ name: localize('vsix extensions', "VSIX Extensions"), extensions: ['vsix'] }], canSelectFiles: true, canSelectMany: true, openLabel: localize('install', "Install") })
		: await filesOfThisComputer();
	await instantiation.createInstance(FromFile).install(files ?? []);
}
export async function installFiles(accessor: ServicesAccessor, one: unknown, all: unknown): Promise<void> {
	const sources = [Array.isArray(all) && all.length ? all : one].flat().filter((source): source is File | URI => source instanceof File || URI.isUri(source));
	await accessor.get(IInstantiationService).createInstance(FromFile).install(sources);
}

const command = { id: SELECT_INSTALL_VSIX_EXTENSION_COMMAND_ID, title: localize2('install from VSIX', "Install from VSIX...") };
MenuRegistry.appendMenuItem(MenuId.CommandPalette, { command: { ...command, category: localize2('extensions', "Extensions") } });
MenuRegistry.appendMenuItem(MenuId.ViewContainerTitle, { command, when: ContextKeyExpr.equals('viewContainer', VIEWLET_ID), group: '3_install', order: 1 });
MenuRegistry.appendMenuItem(MenuId.ExplorerContext, { command: { id: INSTALL_EXTENSION_FROM_VSIX_COMMAND_ID, title: localize('install this file', "Install Extension VSIX") }, when: ResourceContextKey.Extension.isEqualTo('.vsix'), group: 'extensions' });

/** VS Code reads the package.json and the texts of an extension from its address, before anything of it runs. */
class ReadFiles extends Disposable {
	static readonly ID = 'workbench.contrib.cauldronExtensionsFromFiles';

	constructor(@IFileService fileService: IFileService) {
		super();
		this._register(fileService.registerProvider(FILE_SCHEME, new FilesOfFiles()));
	}
}
registerWorkbenchContribution2(ReadFiles.ID, ReadFiles, WorkbenchPhase.BlockStartup);
