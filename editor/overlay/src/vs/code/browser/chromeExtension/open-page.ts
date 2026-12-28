// VS Code's own extensions that do what a project says ask here before they open a page, see extension/from-desktop, and so
// do programs in terminals, see src/open-page.ts of the container tools. The rules are the same as for installed
// extensions, with one more: a program that a person has started, with F5, as a task or in a terminal, opens its page
// inside of Cauldron as soon as its server is there.

import { addDisposableListener } from '../../../base/browser/dom.js';
import { mainWindow } from '../../../base/browser/window.js';
import { Event } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { CommandsRegistry, ICommandService } from '../../../platform/commands/common/commands.js';
import { IInstantiationService } from '../../../platform/instantiation/common/instantiation.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { DEBUG_RUN_COMMAND_ID, DEBUG_START_COMMAND_ID, RESTART_SESSION_ID, SELECT_AND_START_ID } from '../../../workbench/contrib/debug/browser/debugCommands.js';
import { DebugSession } from '../../../workbench/contrib/debug/browser/debugSession.js';
import { IDebugService, IDebugSession } from '../../../workbench/contrib/debug/common/debug.js';
import { AbstractTaskService } from '../../../workbench/contrib/tasks/browser/abstractTaskService.js';
import { ITaskEvent, TaskEventKind, TaskRunSource } from '../../../workbench/contrib/tasks/common/tasks.js';
import { ITaskService } from '../../../workbench/contrib/tasks/common/taskService.js';
import { ITerminalInstance, ITerminalService } from '../../../workbench/contrib/terminal/browser/terminal.js';
import { pageIn, pagesOf, type Run } from '../installedExtensions/pages.js';
import { markOf } from './terminals.js';

/** All with which VS Code says that a person has started a session. Restart is one of them as long as nothing runs. */
const STARTS = new Set([DEBUG_START_COMMAND_ID, DEBUG_RUN_COMMAND_ID, SELECT_AND_START_ID, RESTART_SESSION_ID]);
const TASKS = new Set(['runTask', 'build', 'test', 'reRunTask', 'restartTask'].map(name => `workbench.action.tasks.${name}`));

/** An extension can start the same commands, but what it says comes in a message. A click that a script makes is not trusted. */
function isByHand(): boolean {
	const { event } = window;
	return !!event?.isTrusted && (event instanceof KeyboardEvent || event instanceof MouseEvent);
}

const rootOf = (session: IDebugSession): IDebugSession => session.parentSession ? rootOf(session.parentSession) : session;

/** Whether the last of these commands was from the person. What it starts comes later. */
class Starts extends Disposable {

	isByHand = false;

	constructor(service: ICommandService, commands: Set<string>) {
		super();
		this._register(service.onWillExecuteCommand(({ commandId }) => {
			if (commands.has(commandId)) {
				this.isByHand = isByHand();
			}
		}));
	}
}

/** What somebody has begun with F5. */
class Sessions extends Disposable {

	private readonly starts: Starts;
	/** Of a session, or of a compound, whose sessions share one. */
	private readonly runs = new WeakMap<object, Run>();

	constructor(
		private readonly show: Run['show'],
		@IDebugService private readonly debug: IDebugService,
		@ICommandService commands: ICommandService,
	) {
		super();
		this.starts = this._register(new Starts(commands, STARTS));
		this._register(debug.onWillNewSession(session => this.add(session)));
	}

	private runOf(session: IDebugSession): Run | undefined {
		return this.runs.get(session.compoundRoot ?? session);
	}

	private add(session: IDebugSession): void {
		// VS Code says for each start whether it comes from its own buttons and keys, or from an extension.
		const isTheirs = session instanceof DebugSession && !!session['_options'].startedByUser;
		if (session.parentSession || !isTheirs || !this.starts.isByHand) {
			return;
		}
		const key = session.compoundRoot ?? session;
		if (!this.runs.has(key)) {
			this.runs.set(key, { hasOpened: false, show: this.show });
		}
		// The others of a compound find its run by `compoundRoot`.
		this.starts.isByHand = false;
	}

	/** Nobody says for which session a page is. If one that an extension has started could open it too, it is for nobody. */
	current(): Run | undefined {
		const runs = this.debug.getModel().getSessions()
			.map(rootOf)
			.filter(({ configuration }) => 'serverReadyAction' in configuration)
			.map(session => this.runOf(session));
		return runs.includes(undefined) ? undefined : runs.findLast(run => !run?.hasOpened);
	}
}

/** What somebody has entered in a terminal, or started as a task. Each Enter is a click for one page. */
class Terminals extends Disposable {

	private readonly starts: Starts;
	private readonly runs = new WeakMap<ITerminalInstance, Run>();

	constructor(
		private readonly show: Run['show'],
		@ITerminalService private readonly terminals: ITerminalService,
		@ITaskService private readonly tasks: ITaskService,
		@ICommandService commands: ICommandService,
	) {
		super();
		this.starts = this._register(new Starts(commands, TASKS));
		this._register(tasks.onDidStateChange(event => this.followTask(event)));
		// Before VS Code, which keeps some keys for itself.
		this._register(addDisposableListener(mainWindow, 'keydown', ({ key, isTrusted, target }) => {
			const terminal = key === 'Enter' && isTrusted && this.terminals.instances.find(one => one.domElement.contains(target as Node));
			if (terminal) {
				this.begin(terminal);
			}
		}, true));
		// An extension can write a command into any terminal, also right after the person has.
		const sent = this._register(terminals.createOnInstanceEvent(terminal => Event.map(terminal.onDidSendText, () => terminal)));
		this._register(sent.event(terminal => this.runs.delete(terminal)));
	}

	private begin(terminal: ITerminalInstance): void {
		this.runs.set(terminal, { hasOpened: false, show: this.show });
	}

	private followTask(event: ITaskEvent): void {
		if (event.kind !== TaskEventKind.Start && event.kind !== TaskEventKind.ProcessEnded) {
			return;
		}
		const terminal = this.terminals.instances.find(({ instanceId }) => instanceId === event.terminalId);
		if (!terminal) {
			return;
		}
		// The terminal can be the one of the task before.
		this.runs.delete(terminal);
		// VS Code knows whether a task comes from its own commands or from an extension.
		const isTheirs = this.tasks instanceof AbstractTaskService && this.tasks['_taskRunSources'].get(event.taskId) === TaskRunSource.User;
		if (event.kind === TaskEventKind.Start && isTheirs && this.starts.isByHand) {
			this.starts.isByHand = false;
			this.begin(terminal);
		}
	}

	/** Programs say themselves in which terminal they are. The page is one of the project in any case. */
	runIn(mark: string): Run | undefined {
		const terminal = this.terminals.instances.find(one => markOf(one) === mark);
		return terminal && this.runs.get(terminal);
	}
}

class RunsOfThePerson extends Disposable {

	static readonly ID = 'chromeExtension.runsOfThePerson';

	constructor(@ICommandService commands: ICommandService, @IInstantiationService services: IInstantiationService) {
		super();
		const show = async (address: string) => void await commands.executeCommand('cauldron.show', { view: 'preview', params: { address } }, { beside: true, keepsFocus: true });
		const sessions = this._register(services.createInstance(Sessions, show));
		const terminals = this._register(services.createInstance(Terminals, show));
		this._register(CommandsRegistry.registerCommand('_cauldron.openPage', async (_accessor, address: unknown, terminal?: unknown) => {
			const page = pageIn(address);
			return page !== undefined && pagesOf(services).open(page, { isProgram: true, run: typeof terminal === 'string' ? terminals.runIn(terminal) : sessions.current() });
		}));
	}
}

registerWorkbenchContribution2(RunsOfThePerson.ID, RunsOfThePerson, WorkbenchPhase.BlockStartup);
