// Terminals for programs that the page starts. VS Code itself knows two backends for its terminals: a process of
// its own on the PC, and its server. This is a third one, and it looks the same to the rest of VS Code. So tasks,
// links, splits, and terminals of extensions work as usual.

import { addDisposableListener } from '../../../base/browser/dom.js';
import { mainWindow } from '../../../base/browser/window.js';
import { promiseWithResolvers, timeout } from '../../../base/common/async.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable, DisposableStore } from '../../../base/common/lifecycle.js';
import { IProcessEnvironment } from '../../../base/common/platform.js';
import { ThemeIcon } from '../../../base/common/themables.js';
import { IConfigurationService } from '../../../platform/configuration/common/configuration.js';
import { IInstantiationService } from '../../../platform/instantiation/common/instantiation.js';
import { INotificationService, NoOpNotification, Severity } from '../../../platform/notification/common/notification.js';
import { Registry } from '../../../platform/registry/common/platform.js';
import { MergedEnvironmentVariableCollection } from '../../../platform/terminal/common/environmentVariableCollection.js';
import { deserializeEnvironmentVariableCollections } from '../../../platform/terminal/common/environmentVariableShared.js';
import { FlowControlConstants, IProcessDataEvent, IProcessProperty, IProcessPropertyMap, IProcessReadyEvent, IPtyHostAttachTarget, IShellLaunchConfig, ITerminalBackend, ITerminalBackendRegistry, ITerminalChildProcess, ITerminalEnvironment, ITerminalLaunchError, ITerminalProcessOptions, ITerminalProfile, ITerminalsLayoutInfo, ITerminalsLayoutInfoById, ProcessPropertyType, TerminalExtensions, TerminalIcon, TitleEventSource } from '../../../platform/terminal/common/terminal.js';
import { IWorkspaceContextService } from '../../../platform/workspace/common/workspace.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { ITerminalEditorService, ITerminalGroupService, ITerminalInstance, ITerminalInstanceService, ITerminalService } from '../../../workbench/contrib/terminal/browser/terminal.js';
import { ITerminalProfileService } from '../../../workbench/contrib/terminal/common/terminal.js';
import { IEditorGroupsService } from '../../../workbench/services/editor/common/editorGroupsService.js';
import { IWorkbenchLayoutService, Parts } from '../../../workbench/services/layout/browser/layoutService.js';
import { ILifecycleService } from '../../../workbench/services/lifecycle/common/lifecycle.js';
import { exitReporter, programsOfPage, restoredMark, takeRequest, terminalRecovery } from './page-programs.js';
import { LeftProgram, TerminalOrder, TerminalProgram, TerminalPrograms, TerminalWrite } from './terminal-programs.js';

/** VS Code wants a path for each shell. `profile:ID` is the shell of a profile, and `profile:ID/node` a program there. */
const PROFILE = 'profile:';
/** A program that has said something counts as started long before that, in milliseconds. */
const PATIENCE = 1000;

/** By what VS Code starts a terminal with. */
const programs = new WeakMap<IShellLaunchConfig, ProgramInTerminal>();
/** What the programs in a terminal can say to name it. */
export const markOf = (terminal: ITerminalInstance): string | undefined => programs.get(terminal.shellLaunchConfig)?.mark ?? restoredMark(terminal.persistentProcessId);
interface TerminalInput {
	id: number;
	data: string;
	receipt?: TerminalWrite;
}
const onTerminalInput = new Emitter<TerminalInput>();
/** Before queuing input, so a listener can ask for a receipt. */
export const onDidInputTerminal = onTerminalInput.event;

class ProgramInTerminal extends Disposable implements ITerminalChildProcess {

	private readonly _onProcessData = this._register(new Emitter<IProcessDataEvent | string>());
	readonly onProcessData = this._onProcessData.event;
	private readonly _onProcessReady = this._register(new Emitter<IProcessReadyEvent>());
	readonly onProcessReady = this._onProcessReady.event;
	/** The output of a program that was there before begins with a picture of the screen. VS Code waits for it. */
	private readonly _onProcessReplayComplete = this._register(new Emitter<void>());
	readonly onProcessReplayComplete = this._onProcessReplayComplete.event;
	private readonly _onDidChangeProperty = this._register(new Emitter<IProcessProperty>());
	readonly onDidChangeProperty = this._onDidChangeProperty.event;
	private readonly _onProcessExit = this._register(new Emitter<number | undefined>());
	readonly onProcessExit = this._onProcessExit.event;

	private program: TerminalProgram | undefined;
	private folder = '';
	/** What the terminal has not shown yet, in characters. */
	private unshown = 0;
	private onShown: (() => void) | undefined;
	/** Over when VS Code has done what it does after `start`. */
	private readonly launched = promiseWithResolvers<void>();

	constructor(private readonly isTask: boolean, private readonly keep: boolean, private readonly run: () => TerminalProgram, private readonly isLeaving: () => boolean, private readonly home?: TerminalPrograms) {
		super();
	}

	get id(): number { return this.program?.id ?? 0; }
	get mark(): string | undefined { return this.program?.mark; }
	/** Another page can only find programs that have a number. */
	get shouldPersist(): boolean { return this.keep && this.id !== 0; }

	async start(): Promise<ITerminalLaunchError | undefined> {
		try {
			this.program = this.run();
			this.show(this.program);
			this.setTitle(this.program.title);
			const { pid, folder, title } = await this.program.started;
			const home = this.home;
			let name = home?.profiles[0]?.title ?? title;
			this.program.onRestart = ({ pid, folder }) => {
				this.folder = folder;
				this._onProcessReady.fire({ pid, cwd: folder, windowsPty: undefined });
				// VS Code names each new process after the path of the shell, including after a rebuild.
				setTimeout(() => this.setTitle(name));
			};
			this.program.onRestart({ pid, folder });
			if (home) {
				// Process titles leave names set by the user or an extension alone.
				const changed = () => {
					const next = home.profiles[0]?.title;
					if (next && name !== next) {
						name = next;
						this.setTitle(name);
					}
				};
				home.addEventListener('change', changed);
				const stop = () => home.removeEventListener('change', changed);
				this.program.ended.then(stop, stop);
			}
			return undefined;
		} catch (error) {
			return { message: error instanceof Error ? error.message : String(error) };
		} finally {
			this._onProcessReplayComplete.fire();
			setTimeout(() => this.launched.resolve());
		}
	}

	private setTitle(value: string): void {
		this._onDidChangeProperty.fire({ type: ProcessPropertyType.Title, value });
	}

	private async show({ output, started, ended }: TerminalProgram): Promise<void> {
		const reader = output.getReader();
		while (true) {
			if (this.unshown > FlowControlConstants.HighWatermarkChars) {
				await new Promise<void>(resolve => this.onShown = resolve);
			}
			const { value } = await reader.read().catch(() => ({ value: undefined }));
			if (value === undefined) {
				break;
			}
			this.unshown += value.length;
			if (this.isTask) {
				// In a terminal that is there already, a task only listens for errors and for the end after the start, and a
				// program can say all of it before. Without a start, it is what the terminal waits for.
				await Promise.race([this.launched.promise, timeout(PATIENCE)]);
			}
			this._onProcessData.fire(value);
		}
		const hasRun = await started.then(() => true, () => false);
		if (hasRun) {
			await this.launched.promise;
			// The types only have the code, but VS Code also takes the reason, as from `start`.
			const reasonOf = (error: { message: string; code?: unknown }) => typeof error.code === 'number' ? { code: error.code, message: error.message } as unknown as number : undefined;
			this._onProcessExit.fire(await ended.catch(reasonOf));
		}
	}

	acknowledgeDataEvent(charCount: number): void {
		this.unshown = Math.max(this.unshown - charCount, 0);
		if (this.unshown <= FlowControlConstants.LowWatermarkChars) {
			this.goOn();
		}
	}

	private goOn(): void {
		this.onShown?.();
		this.onShown = undefined;
	}

	/** VS Code also closes all terminals when the page goes away. */
	shutdown(): void {
		if (this.isLeaving() && this.shouldPersist) {
			this.program?.leave();
		} else {
			this.program?.close();
		}
		this.goOn();
	}

	async detach(): Promise<void> {
		this.program?.leave();
		this.goOn();
	}

	input(data: string): void {
		if (!this.id) {
			return this.program?.write(data);
		}
		const input: TerminalInput = { id: this.id, data };
		onTerminalInput.fire(input);
		this.program?.write(data, input.receipt);
	}

	/** Each character is a byte. */
	async processBinary(data: string): Promise<void> {
		this.program?.write(Uint8Array.from(data, char => char.charCodeAt(0)));
	}

	sendSignal(signal: string): void {
		this.program?.signal(signal);
	}

	resize(cols: number, rows: number): void {
		this.program?.resize(cols, rows);
	}

	async getInitialCwd(): Promise<string> { return this.folder; }
	async getCwd(): Promise<string> { return this.folder; }

	async refreshProperty<T extends ProcessPropertyType>(property: T): Promise<IProcessPropertyMap[T]> {
		const known = property === ProcessPropertyType.Cwd || property === ProcessPropertyType.InitialCwd ? this.folder : undefined;
		return known as IProcessPropertyMap[T];
	}

	clearBuffer(): void { }
	async setUnicodeVersion(): Promise<void> { }
	async updateProperty(): Promise<void> { }
}

class PageTerminals extends Disposable implements ITerminalBackend {

	readonly remoteAuthority = undefined;
	readonly isResponsive = true;
	readonly whenReady = Promise.resolve();
	readonly onPtyHostUnresponsive = Event.None;
	readonly onPtyHostResponsive = Event.None;
	readonly onPtyHostRestart = Event.None;
	readonly onDidRequestDetach = Event.None;

	private readonly isLeaving = () => this.lifecycleService.willShutdown;
	/** From these, VS Code computes those of the next terminal. */
	private told: TerminalPrograms['variables'];
	private readonly recovery: ReturnType<typeof terminalRecovery>;

	constructor(
		private readonly programs: TerminalPrograms,
		private readonly notifications: INotificationService,
		private readonly configurationService: IConfigurationService,
		private readonly lifecycleService: ILifecycleService,
		private readonly workspaceContextService: IWorkspaceContextService,
		instantiationService: IInstantiationService,
	) {
		super();
		this.recovery = terminalRecovery(programs, async () => {
			// whenReady includes deserializing editor inputs. Waiting for whenRestored could wait for a terminal.
			await instantiationService.invokeFunction(accessor => accessor.get(IEditorGroupsService)).whenReady;
			const editors = instantiationService.invokeFunction(accessor => accessor.get(ITerminalEditorService));
			return editors.instances.flatMap(({ shellLaunchConfig }) => shellLaunchConfig.attachPersistentProcess?.id ?? []);
		}, () => notifications.error('Some terminals could not be restored.'), id => {
			const terminals = instantiationService.invokeFunction(accessor => accessor.get(ITerminalService));
			return terminals.instances.find(instance => instance.shellLaunchConfig.attachPersistentProcess?.id === id)?.xterm?.raw;
		});
	}

	async getProfiles(): Promise<ITerminalProfile[]> {
		const ours = this.programs.profiles.map(({ id, title, icon = 'terminal' }, i): ITerminalProfile => ({
			profileName: title,
			path: `${PROFILE}${id}`,
			isDefault: i === 0,
			icon: ThemeIcon.fromId(icon),
		}));
		return [...ours, ...this.profilesOfUser()];
	}

	/** VS Code's own defaults name shells that a container may not have. */
	private profilesOfUser(): ITerminalProfile[] {
		const { userValue, workspaceValue } = this.configurationService.inspect<Record<string, Partial<ITerminalProfile> | null>>('terminal.integrated.profiles.linux');
		return Object.entries({ ...userValue, ...workspaceValue }).flatMap(([profileName, profile]) => {
			const paths: unknown = profile?.path;
			const path = Array.isArray(paths) ? paths[0] : paths;
			return typeof path === 'string' ? [{ ...profile, profileName, path, isDefault: false }] : [];
		});
	}

	async getDefaultSystemShell(): Promise<string> {
		return `${PROFILE}${this.programs.profiles[0]?.id ?? ''}`;
	}

	async getEnvironment(): Promise<IProcessEnvironment> { return { ...(this.told = this.programs.variables) }; }
	async getShellEnvironment(): Promise<IProcessEnvironment> { return this.getEnvironment(); }

	async createProcess(launch: IShellLaunchConfig, folder: string, columns: number, rows: number, _unicodeVersion: '6' | '11', env: IProcessEnvironment, options: ITerminalProcessOptions, keep: boolean): Promise<ITerminalChildProcess> {
		const { executable = '', args = [], env: chosen } = launch;
		const [, profile, command = undefined] = /^profile:([^/]*)(?:\/(.+))?$/.exec(executable) ?? [undefined, undefined, executable];
		// The folder and the variables of the workspace mean nothing in another place.
		const first = this.programs.profiles[0];
		const isAtHome = !!first?.takesSettings && (!profile || profile === first.id);
		const order: TerminalOrder = {
			profile,
			command,
			args: typeof args === 'string' ? [args] : args,
			folder: isAtHome || launch.cwd ? folder : '',
			variables: isAtHome ? variablesOf(chosen, env, options, this.told) : async () => withoutGaps({ ...chosen }),
			folders: this.workspaceContextService.getWorkspace().folders.map(({ uri }) => uri.toString()),
			columns,
			rows,
			isTask: launch.type === 'Task',
			keep,
			takeRequest: take => takeRequest(chosen, env, take),
			reportExit: exitReporter(launch, (message, action) => {
				const answer = promiseWithResolvers<boolean>();
				const handle = this.notifications.prompt(Severity.Error, message.replaceAll('](', '] ('), [
					{ label: action, run: () => answer.resolve(true) },
				], { onCancel: () => answer.resolve(false) });
				return handle instanceof NoOpNotification ? undefined : answer.promise;
			}),
		};
		const home = isAtHome && !command && !order.isTask ? this.programs : undefined;
		const program = new ProgramInTerminal(order.isTask, keep, () => this.programs.start(order), this.isLeaving, home);
		programs.set(launch, program);
		return program;
	}

	async attachToProcess(id: number): Promise<ITerminalChildProcess | undefined> {
		return new ProgramInTerminal(false, true, () => this.recovery.attach(id), this.isLeaving);
	}

	async attachToRevivedProcess(id: number, pid: number): Promise<ITerminalChildProcess | undefined> {
		return new ProgramInTerminal(false, true, await this.recovery.editor(id, pid), this.isLeaving);
	}

	async getTerminalLayoutInfo(): Promise<ITerminalsLayoutInfo | undefined> {
		const left = await this.recovery.panel();
		if (!left?.programs.length) {
			return undefined;
		}
		const { tabs = [], background } = (left.arrangement ?? {}) as Partial<ITerminalsLayoutInfoById>;
		const byId = new Map(left.programs.map(program => [program.id, targetOf(program)]));
		const take = (id: number) => {
			const target = byId.get(id) ?? null;
			byId.delete(id);
			return target;
		};
		const arranged = tabs.map(tab => ({ ...tab, terminals: tab.terminals.map(({ relativeSize, terminal }) => ({ relativeSize, terminal: take(terminal) })) }));
		const hidden = background?.map(take) ?? null;
		// Nobody should have to look for a program because the page was too slow to write down where it was.
		const others = [...byId.values()].map(terminal => ({ isActive: false, activePersistentProcessId: terminal.id, terminals: [{ relativeSize: 1, terminal }] }));
		return { tabs: [...arranged.filter(({ terminals }) => terminals.some(({ terminal }) => terminal)), ...others], background: hidden };
	}

	/** Without an arrangement, the page goes away. The next one still needs it. */
	async setTerminalLayoutInfo(arrangement?: ITerminalsLayoutInfoById): Promise<void> {
		if (arrangement) {
			this.programs.arrange(arrangement);
		}
	}

	async updateTitle(id: number, name: string, source: TitleEventSource): Promise<void> {
		if (source === TitleEventSource.Api) {
			this.programs.change(id, { name });
		}
	}

	async updateIcon(id: number, _userInitiated: boolean, icon: TerminalIcon): Promise<void> {
		if (ThemeIcon.isThemeIcon(icon)) {
			this.programs.change(id, { icon: icon.id });
		}
	}

	async listProcesses(): Promise<[]> { return []; }
	async requestDetachInstance(): Promise<undefined> { return undefined; }
	async acceptDetachInstanceReply(): Promise<void> { }
	async persistTerminalState(): Promise<void> { }
	async reduceConnectionGraceTime(): Promise<void> { }
	async getLatency(): Promise<[]> { return []; }
	async getPerformanceMarks(): Promise<[]> { return []; }
	async getWslPath(original: string): Promise<string> { return original; }
	async setNextCommandId(): Promise<void> { }
	async installAutoReply(): Promise<void> { }
	async uninstallAllAutoReplies(): Promise<void> { }
	setReady(): void { }
	restartPtyHost(): void { }
}

function targetOf({ id, pid, title, name, icon = 'terminal', folder }: LeftProgram): IPtyHostAttachTarget {
	return {
		id,
		pid,
		title: name ?? title,
		titleSource: name ? TitleEventSource.Api : TitleEventSource.Process,
		icon: ThemeIcon.fromId(icon),
		cwd: folder,
		workspaceId: '',
		workspaceName: '',
		isOrphan: true,
		fixedDimensions: undefined,
		environmentVariableCollections: undefined,
		hasChildProcesses: true,
		shellIntegrationNonce: '',
	};
}

/**
 * VS Code has computed `env` from what it was told, and that can be old: the shell has not answered yet, or the project
 * was made again with other variables. So only what it has changed counts, and what extensions add goes on top of `given`.
 */
function variablesOf(chosen: ITerminalEnvironment | undefined, env: IProcessEnvironment, { environmentVariableCollections: collections, workspaceFolder }: ITerminalProcessOptions, told: TerminalPrograms['variables']): TerminalOrder['variables'] {
	return async given => {
		const all: IProcessEnvironment = { ...given, ...withoutGaps(env, (name, value) => value !== told?.[name] || value === chosen?.[name]) };
		const merged = collections && new MergedEnvironmentVariableCollection(deserializeEnvironmentVariableCollections(collections));
		const names = [...merged?.getVariableMap({ workspaceFolder }).keys() ?? []];
		if (names.some(name => told?.[name] !== given[name])) {
			for (const name of names) {
				all[name] = chosen?.[name] ?? given[name];
			}
			await merged?.applyToProcessEnvironment(all, { workspaceFolder });
		}
		return withoutGaps(all, (name, value) => value !== given[name]);
	};
}

/** VS Code writes null for a variable that should not be there. */
function withoutGaps(env: Record<string, string | null | undefined>, filter: (name: string, value: string) => boolean = () => true): Record<string, string> {
	return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && filter(entry[0], entry[1])));
}

class PageTerminalsContribution extends Disposable {

	static readonly ID = 'chromeExtension.terminals';

	constructor(
		@IConfigurationService configurationService: IConfigurationService,
		@IInstantiationService instantiationService: IInstantiationService,
		@ILifecycleService lifecycleService: ILifecycleService,
		@INotificationService notifications: INotificationService,
		@ITerminalInstanceService instanceService: ITerminalInstanceService,
		@IWorkspaceContextService workspaceContextService: IWorkspaceContextService,
	) {
		super();
		const programs = programsOfPage();
		if (!programs) {
			return;
		}
		const backend = this._register(new PageTerminals(programs, notifications, configurationService, lifecycleService, workspaceContextService, instantiationService));
		Registry.as<ITerminalBackendRegistry>(TerminalExtensions.Backend).registerTerminalBackend(backend);
		instanceService.didRegisterBackend(backend);
		programs.addEventListener('change', () => instantiationService.invokeFunction(accessor => accessor.get(ITerminalProfileService)).refreshAvailableProfiles());
	}
}

registerWorkbenchContribution2(PageTerminalsContribution.ID, PageTerminalsContribution, WorkbenchPhase.BlockStartup);

/** Whoever opens a project can type a command at once. If something else has the keyboard by then, it keeps it. */
class FirstKeyboard extends Disposable {

	static readonly ID = 'chromeExtension.firstKeyboard';

	constructor(
		@ITerminalGroupService groupService: ITerminalGroupService,
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
	) {
		super();
		if (!programsOfPage()) {
			return;
		}
		const listeners = this._register(new DisposableStore());
		const stop = () => listeners.dispose();
		// A person can choose another place even before the terminal is ready.
		for (const type of ['pointerdown', 'keydown']) {
			listeners.add(addDisposableListener(mainWindow, type, stop, true));
		}
		const first = (terminal: ITerminalInstance | undefined) => {
			if (!terminal) {
				return stop();
			}
			listeners.add(terminal.onDisposed(stop));
			listeners.add(groupService.onDidChangeActiveInstance(active => {
				if (active !== terminal) {
					stop();
				}
			}));
			void this.give(terminal, listeners);
		};
		// The first prompt can already be visible by the time AfterRestored runs in an idle callback.
		if (groupService.activeInstance) {
			first(groupService.activeInstance);
		} else {
			listeners.add(Event.once(groupService.onDidChangeActiveInstance)(first));
			void this.layoutService.whenRestored.then(() => {
				if (!this.layoutService.isVisible(Parts.PANEL_PART)) {
					stop();
				}
			});
		}
	}

	private async give(terminal: ITerminalInstance, listeners: DisposableStore): Promise<void> {
		await terminal.xtermReadyPromise;
		if (listeners.isDisposed) {
			return;
		}
		const give = () => {
			const { activeElement, body } = mainWindow.document;
			// VS Code itself gives it to an editor group without an editor.
			const isFree = !activeElement || activeElement === body || activeElement.matches('.editor-group-container.empty');
			if (isFree && this.layoutService.isVisible(Parts.PANEL_PART)) {
				terminal.focus();
			}
			if (!isFree || terminal.hasFocus) {
				listeners.dispose();
			}
		};
		// A project loads in a hidden frame, where nothing can take it. The window gets it when the frame is shown.
		listeners.add(addDisposableListener(mainWindow, 'focus', give));
		listeners.add(addDisposableListener(mainWindow.document, 'focusout', () => setTimeout(() => !listeners.isDisposed && give())));
		give();
	}
}

registerWorkbenchContribution2(FirstKeyboard.ID, FirstKeyboard, WorkbenchPhase.BlockRestore);
