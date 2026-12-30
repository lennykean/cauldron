// The Agent panel displays the selected session's terminal.
//
// The engine keeps sessions running when the panel closes.

import './agents.css';
import { $, addDisposableListener, append, clearNode, Dimension, EventType, getActiveElement, isAncestorOfActiveElement, isHTMLElement } from '../../../base/browser/dom.js';
import { StandardKeyboardEvent } from '../../../base/browser/keyboardEvent.js';
import { mainWindow } from '../../../base/browser/window.js';
import { promiseWithResolvers } from '../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../base/common/cancellation.js';
import { Codicon } from '../../../base/common/codicons.js';
import { onUnexpectedError } from '../../../base/common/errors.js';
import { Emitter } from '../../../base/common/event.js';
import { KeyCode, KeyMod } from '../../../base/common/keyCodes.js';
import { Disposable, DisposableMap, DisposableStore, MutableDisposable } from '../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../base/common/platform.js';
import { ThemeIcon } from '../../../base/common/themables.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { Action2, MenuId, registerAction2 } from '../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../platform/configuration/common/configuration.js';
import { ContextKeyExpr, IContextKeyService } from '../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../platform/contextview/browser/contextView.js';
import { IDialogService } from '../../../platform/dialogs/common/dialogs.js';
import { IHoverService } from '../../../platform/hover/browser/hover.js';
import { SyncDescriptor } from '../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService, ServicesAccessor } from '../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../platform/keybinding/common/keybinding.js';
import { KeybindingWeight } from '../../../platform/keybinding/common/keybindingsRegistry.js';
import { INotificationService } from '../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../platform/opener/common/opener.js';
import { Registry } from '../../../platform/registry/common/platform.js';
import { IQuickInputService } from '../../../platform/quickinput/common/quickInput.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../platform/storage/common/storage.js';
import { TerminalExitReason, TerminalLocation, TitleEventSource } from '../../../platform/terminal/common/terminal.js';
import { IThemeService } from '../../../platform/theme/common/themeService.js';
import { ViewPane } from '../../../workbench/browser/parts/views/viewPane.js';
import { ViewPaneContainer } from '../../../workbench/browser/parts/views/viewPaneContainer.js';
import { IViewletViewOptions } from '../../../workbench/browser/parts/views/viewsViewlet.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { FocusedViewContext } from '../../../workbench/common/contextkeys.js';
import { Extensions, IViewContainersRegistry, IViewDescriptorService, IViewsRegistry, ViewContainerLocation } from '../../../workbench/common/views.js';
import { ITerminalInstance, ITerminalInstanceService, ITerminalService } from '../../../workbench/contrib/terminal/browser/terminal.js';
import { TerminalContextKeys } from '../../../workbench/contrib/terminal/common/terminalContextKey.js';
import { IEditorService } from '../../../workbench/services/editor/common/editorService.js';
import { IWorkbenchLayoutService, Parts } from '../../../workbench/services/layout/browser/layoutService.js';
import { IViewsService } from '../../../workbench/services/views/common/viewsService.js';
import { AgentDocker, AgentKind, AgentMark, AgentPrograms, AgentSession } from './agent-programs.js';
import { isMarkBoxBusy, isMarkBoxVisible, onMarkBoxVisibilityChanged, registerMarkBox } from './mark-box.js';
import { TerminalWrite } from './terminal-programs.js';
import { onDidInputTerminal } from './terminals.js';

const TITLE = 'Agent';
const VIEW = 'cauldron.agents';
const CONTAINER = 'workbench.view.cauldron.agents';
const NEW = 'cauldron.agents.new';
const NEW_LINE = 'cauldron.agents.newLine';
const FOCUS = 'cauldron.agents.switch';
/** `2/5` while an agent points at five lines and somebody looks at the second one. The extension sets it. */
const MARKS = 'cauldron.marks';
/** The extension shows what the project of the window may use. */
const ACCESS = 'cauldron.showAccess';
const DOCKER: readonly [AgentDocker, string][] = [['always', 'Always'], ['asks', 'Ask First'], ['never', 'Never']];
/** What the program of an agent draws needs this many pixels: 64 columns, and 72 in a wide window. */
const WIDTH = { usual: 486, wide: 546, isWideFrom: 1728 };
/** The explorer only stays next to the panel if this much is left for the code. */
const MIDDLE = 900;

let programs: AgentPrograms | undefined;

/** Has to be called before VS Code starts. */
export function setAgents(value: AgentPrograms): void {
	programs = value;
	const container = Registry.as<IViewContainersRegistry>(Extensions.ViewContainersRegistry).registerViewContainer({
		id: CONTAINER,
		title: { value: TITLE, original: TITLE },
		icon: Codicon.agent,
		order: 0,
		ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [CONTAINER, { mergeViewWithContainerWhenSingleView: true }]),
		storageId: CONTAINER,
		alwaysUseContainerInfo: true,
	}, ViewContainerLocation.AuxiliaryBar, { doNotRegisterOpenCommand: true });
	Registry.as<IViewsRegistry>(Extensions.ViewsRegistry).registerViews([{
		id: VIEW,
		name: { value: TITLE, original: TITLE },
		containerIcon: Codicon.agent,
		ctorDescriptor: new SyncDescriptor(AgentsView),
		canToggleVisibility: false,
		canMoveView: true,
	}], container);
	registerActions();
	CommandsRegistry.registerCommand('_cauldron.shownAgent', accessor => {
		const views = accessor.get(IViewsService);
		const session = views.isViewVisible(VIEW) ? views.getActiveViewWithId<AgentsView>(VIEW)?.shownSession : undefined;
		return { session, busy: isMarkBoxBusy() };
	});
	registerMarkBox(async (instantiation, mark, question) => {
		const view = await instantiation.invokeFunction(accessor => accessor.get(IViewsService).getActiveViewWithId<AgentsView>(VIEW) ?? openPanel(accessor));
		if (!view) {
			throw new Error('Open the agent panel first.');
		}
		await view.ask(mark, question);
	});
}

class AgentsView extends ViewPane {

	private readonly programs = programs!;
	private surface!: HTMLElement;
	private list!: HTMLElement;
	private readonly rows = this._register(new DisposableMap<number, Row>());
	private screen!: HTMLElement;
	private message!: HTMLElement;
	/** The way through the lines that an agent points at. */
	private marks!: HTMLElement;
	/** Changes in the project since the shown session's prompt. */
	private changes!: HTMLButtonElement;
	private changesSummary!: HTMLElement;
	/** Whether it can use Docker, when somebody starts one for the first time. */
	private offer!: HTMLElement;
	private size: Dimension | undefined;
	/** The number of the session whose terminal is there. */
	private shown: number | undefined;
	private choosing: CancellationTokenSource | undefined;
	/** Buffered input belongs to this launch even after a different session is selected. */
	private launch: { progress: string; typed: string } | undefined;
	/** Undefined without a previous focus request. Null if the requested return target is unavailable. */
	private origin: HTMLElement | null | undefined;
	private readonly pendingFocus = this._register(new MutableDisposable<DisposableStore>());
	private readonly terminals = this._register(new Terminals(this.instantiationService));
	private readonly sending = new Map<number, { prompt: string; receipt: TerminalWrite }>();
	private readonly inMessage = this._register(new DisposableStore());

	constructor(
		options: IViewletViewOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService,
		@IQuickInputService private readonly quickInput: IQuickInputService,
		@IDialogService private readonly dialogService: IDialogService,
		@INotificationService private readonly notificationService: INotificationService,
		@ICommandService private readonly commandService: ICommandService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
	}

	protected override renderBody(body: HTMLElement): void {
		super.renderBody(body);
		const view = append(body, $('.cauldron-agents', { tabindex: '-1' }));
		this.surface = view;
		this.list = append(view, $('.sessions', { role: 'listbox', 'aria-label': 'Sessions' }));
		// The styles of VS Code for a terminal next to code fit here, too.
		this.screen = append(view, $('.screen.terminal-overflow-guard.terminal-editor'));
		this.message = append(view, $('.message', { tabindex: '-1' }));
		this._register(addDisposableListener(this.message, EventType.KEY_DOWN, event => this.type(event)));

		this.offer = append(view, $('.offer'));
		this.addOffer();

		this.marks = append(view, $('.marks'));
		append(this.marks, $('span', { role: 'status' }));
		this.addWay(Codicon.arrowUp, 'Previous Mark', 'cauldron.marks.previous');
		this.addWay(Codicon.arrowDown, 'Next Mark', 'cauldron.marks.next');
		this._register(this.scopedContextKeyService.onDidChangeContext(event => event.affectsSome(new Set([MARKS])) && this.drawMarks()));
		this._register(onMarkBoxVisibilityChanged(() => this.drawMarks()));
		this.drawMarks();

		this.changes = append(view, $('button.changes', { type: 'button' })) as HTMLButtonElement;
		this.changesSummary = append(this.changes, $('span.summary', { role: 'status' }));
		const action = append(this.changes, $('span.action'));
		action.textContent = 'Review';
		this._register(addDisposableListener(this.changes, 'click', () => {
			if (this.shown !== undefined) {
				this.programs.review?.(this.shown).catch(error => this.notificationService.error(error));
			}
		}));

		const forgetOrigin = () => { this.origin = undefined; };
		this._register({ dispose: forgetOrigin });
		this._register({ dispose: () => this.choosing?.cancel() });
		this._register(this.onDidBlur(forgetOrigin));
		this._register(this.onDidChangeBodyVisibility(visible => {
			if (!visible) {
				this.choosing?.cancel();
				forgetOrigin();
			}
			this.update();
		}));
		this._register(eventOf(this.programs, () => this.update()));
		this._register(onDidInputTerminal(input => {
			input.receipt = this.noteInput(input.id, input.data);
		}));
		// The times go on by themselves.
		const clock = mainWindow.setInterval(() => this.isBodyVisible() && this.drawRows(), 1000);
		this._register({ dispose: () => mainWindow.clearInterval(clock) });
		this.update();
	}

	private addWay(icon: ThemeIcon, name: string, command: string): void {
		const button = append(this.marks, $(`button${ThemeIcon.asCSSSelector(icon)}`, { 'aria-label': name }));
		const key = this.keybindingService.lookupKeybinding(command)?.getLabel();
		button.title = key ? `${name} (${key})` : name;
		// The next question can be typed right away.
		this._register(addDisposableListener(button, EventType.MOUSE_DOWN, event => event.preventDefault()));
		this._register(addDisposableListener(button, 'click', () => this.commandService.executeCommand(command)));
	}

	/** It never takes the keyboard: whoever types goes on, and the line goes away. */
	private addOffer(): void {
		const question = append(this.offer, $('span.question', { id: 'cauldron-agents-offer' }));
		const answers = append(this.offer, $('.answers', { role: 'radiogroup', 'aria-labelledby': question.id }));
		for (const [state, label] of DOCKER) {
			const button = append(answers, $('button', { role: 'radio', 'aria-checked': String(state === 'always') }));
			button.textContent = label;
			this._register(addDisposableListener(button, EventType.MOUSE_DOWN, event => event.preventDefault()));
			this._register(addDisposableListener(button, 'click', () => this.programs.chooseDocker(state).catch(error => this.notificationService.error(error))));
		}
	}

	private drawOffer(): void {
		const { offer } = this.programs;
		this.offer.classList.toggle('there', !!offer);
		if (offer) {
			this.offer.firstElementChild!.textContent = `Docker access for agents and terminals in ${offer.project}`;
		}
	}

	private drawMarks(): void {
		const [at, count] = (this.scopedContextKeyService.getContextKeyValue<string>(MARKS) ?? '').split('/').map(Number);
		this.marks.classList.toggle('there', !!count && !isMarkBoxVisible());
		this.marks.firstElementChild!.textContent = at ? `Mark ${at} of ${count}` : count === 1 ? '1 mark' : `${count} marks`;
		this.layoutTerminal();
	}

	private drawChanges(): void {
		const session = this.shown !== undefined ? this.programs.sessions.find(({ id }) => id === this.shown) : undefined;
		const changes = !this.launch ? session?.changes : undefined;
		const isThere = !!changes && changes.files > 0;
		this.changes.classList.toggle('there', isThere);
		if (isThere) {
			const count = changes.files === 1 ? '1 file' : `${changes.files} files`;
			const parts: (string | HTMLElement)[] = [count];
			if (changes.added > 0) {
				const added = $('span.added');
				added.textContent = `+${changes.added}`;
				parts.push(added);
			}
			if (changes.removed > 0) {
				const removed = $('span.removed');
				removed.textContent = `\u2212${changes.removed}`;
				parts.push(removed);
			}
			this.changesSummary.replaceChildren(...parts);
			const when = clockTime(changes.since);
			this.changes.title = changes.sharedProject ? `Environment changes since ${when}` : `Since ${when}`;
		}
		this.layoutTerminal();
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.size = new Dimension(width, height);
		this.layoutTerminal();
	}

	private layoutTerminal(): void {
		if (!this.size) {
			return;
		}
		// 6 px above and below it, and VS Code keeps 20 px at its left.
		const height = this.size.height - this.list.offsetHeight - this.offer.offsetHeight - this.marks.offsetHeight - this.changes.offsetHeight;
		this.terminals.get(this.shown)?.layout(new Dimension(this.size.width - 12, Math.max(height - 12, 0)));
	}

	/** Shows what is there now. */
	private update(): void {
		const { sessions } = this.programs;
		this.syncDrafts(sessions);
		this.terminals.keep(sessions.map(({ id }) => id));
		if (!sessions.some(({ id }) => id === this.shown)) {
			// Resume replaces terminal handles but keeps the agent session.
			const previous = this.shown === undefined ? undefined : this.rows.get(this.shown)?.session;
			const resumed = previous?.session ? sessions.find(one => one.session === previous.session) : undefined;
			this.shown = (resumed ?? sessions.findLast(({ isHere }) => isHere) ?? sessions.at(-1))?.id;
		}
		this.drawRows();
		this.drawOffer();
		this.drawChanges();
		this.drawMessage();
		if (this.isBodyVisible() && !this.launch && this.shown !== undefined) {
			this.terminals.show(this.shown, this.screen);
			this.layoutTerminal();
		} else {
			this.terminals.hide();
		}
	}

	private drawRows(): void {
		const { sessions } = this.programs;
		for (const [id, row] of this.rows) {
			if (!sessions.some(session => session.id === id)) {
				if (getActiveElement() === row.element) {
					const other = row.element.nextElementSibling ?? row.element.previousElementSibling;
					(isHTMLElement(other) ? other : this.surface).focus();
				}
				this.rows.deleteAndDispose(id);
				row.element.remove();
			}
		}
		this.list.classList.toggle('empty', sessions.length === 0);
		for (const session of sessions) {
			const isShown = session.id === this.shown && !this.launch;
			if (isShown && this.isBodyVisible()) {
				look(session);
			}
			let row = this.rows.get(session.id);
			if (!row) {
				this.rows.set(session.id, row = new Row());
				this.list.append(row.element);
				row.add(addDisposableListener(row.end, 'click', event => {
					event.stopPropagation();
					this.end(session.id);
				}));
				row.add(addDisposableListener(row.element, 'click', () => this.select(session.id)));
				row.add(addDisposableListener(row.element, 'dblclick', event => {
					const apart = event.metaKey || event.ctrlKey;
					if (event.target !== row!.end && (apart || !row!.session!.isHere)) {
						this.programs.open(session.id, { apart });
					}
				}));
				row.add(addDisposableListener(row.element, EventType.KEY_DOWN, event => this.onKey(new StandardKeyboardEvent(event), session.id)));
			}
			row.update(session, isShown);
		}
	}

	private onKey(event: StandardKeyboardEvent, id: number): void {
		const row = this.rows.get(id);
		if (!row?.session) {
			return;
		}
		if (event.equals(KeyCode.DownArrow) || event.equals(KeyCode.UpArrow)) {
			// Retained screens keep their position here even when the engine drops them from its list.
			const other = event.equals(KeyCode.DownArrow) ? row.element.nextElementSibling : row.element.previousElementSibling;
			if (isHTMLElement(other)) {
				other.focus();
			}
		} else if (event.equals(KeyCode.Enter) || event.equals(KeyCode.Space)) {
			this.select(id);
		} else if (event.equals(KeyCode.Delete) || (isMacintosh && event.equals(KeyMod.CtrlCmd | KeyCode.Backspace))) {
			// Holding Delete must not close the next row when focus moves.
			if (!event.browserEvent.repeat) {
				void this.end(id);
			}
		} else if (!row.session.isHere && event.equals(KeyMod.CtrlCmd | KeyCode.Enter)) {
			if (!event.browserEvent.repeat) {
				this.programs.open(id);
			}
		} else {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
	}

	/** In place of the terminal, as long as there is none. */
	private drawMessage(): void {
		const active = getActiveElement();
		const focused = isHTMLElement(active) && active.parentElement === this.message ? active.dataset.kind : undefined;
		this.inMessage.clear();
		clearNode(this.message);
		const isEmpty = this.programs.sessions.length === 0;
		this.message.classList.toggle('there', !!this.launch || isEmpty);
		if (this.launch) {
			append(this.message, $('p', { role: 'status' })).textContent = this.launch.progress;
			if (this.launch.typed) {
				append(this.message, $('p.typed')).textContent = this.launch.typed;
			}
		} else if (isEmpty) {
			let target: HTMLElement | undefined;
			for (const kind of this.programs.kinds) {
				const button = append(this.message, $('button.kind', { 'data-kind': kind.id }));
				append(button, $(`span${ThemeIcon.asCSSSelector(ThemeIcon.fromId(kind.icon))}`, { 'aria-hidden': 'true' }));
				append(button, $('span')).textContent = kind.name;
				this.inMessage.add(addDisposableListener(button, 'click', () => this.start(kind.id)));
				if (kind.id === focused) {
					target = button;
				}
			}
			if (focused !== undefined && this.isBodyVisible()) {
				// eslint-disable-next-line no-restricted-syntax
				(target ?? this.message.querySelector('button'))?.focus();
			}
		}
	}

	private type(event: KeyboardEvent): void {
		if (!this.launch || event.ctrlKey || event.metaKey) {
			return;
		}
		if (event.key === 'Backspace') {
			this.launch.typed = this.launch.typed.slice(0, -1);
		} else if (event.key.length === 1) {
			this.launch.typed += event.key;
		} else {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		this.drawMessage();
	}

	private select(id: number, focus = true): void {
		this.choosing?.cancel();
		this.launch = undefined;
		this.shown = id;
		this.update();
		if (focus) {
			this.focusSession();
		}
	}

	get shownSession(): string | undefined {
		return this.programs.sessions.find(session => session.id === this.shown)?.session;
	}

	private syncDrafts(sessions: readonly AgentSession[]): void {
		const live = new Set(sessions.filter(one => one.state !== 'ended').map(one => one.session));
		for (const [, row] of this.rows) {
			const previous = row.session;
			if (previous?.session && previous.state !== 'ended' && !live.has(previous.session)) {
				saveDraft(previous.session, undefined);
			}
		}
	}

	private noteInput(id: number, data: string): TerminalWrite | undefined {
		const sending = this.sending.get(id);
		if (sending && (data === sending.prompt + '\r' || data === '\x1b[200~' + sending.prompt + '\x1b[201~\r')) {
			this.sending.delete(id);
			return sending.receipt;
		}
		const session = this.programs.sessions.find(one => one.id === id);
		// Keys typed while the agent asks a permission question answer that prompt, not a new message.
		if (!session?.session || session.state === 'asks' || session.state === 'ended') {
			return;
		}
		const key = session.session;
		const before = readDraft(key);
		const after = recordTerminalInput(before?.state === 'empty' ? undefined : before?.state, data);
		if (after === 'empty') {
			const receipt = pendingSubmit(key, before);
			return { written: receipt.finish };
		}
		if (after !== undefined && after !== before?.state) {
			saveDraft(key, after, before?.pending);
		}
		return undefined;
	}

	/** Only a session started in this project has both a known name and a terminal for prompts. */
	private promptFor(mark: AgentMark, draft = readDraft(mark.session)): AgentSession {
		const session = this.programs.sessions.find(one => one.isHere && one.session && one.session === mark.session && one.agent === mark.agent);
		if (!session || session.state === 'ended') {
			throw new Error('This session is not in the agent panel.');
		}
		if (this.launch || session.state !== 'done') {
			throw new Error(`Wait for ${mark.agent} to finish.`);
		}
		if (draft === undefined) {
			throw new Error('Input status unavailable.');
		}
		if (!isEmptyPrompt(draft)) {
			throw new Error(`Unsent input in ${mark.agent}.`);
		}
		return session;
	}

	async ask(mark: AgentMark, question: string): Promise<void> {
		const session = this.promptFor(mark);
		// Start with a word so a file name beginning with `!` or `/` is never read as an agent command.
		const prompt = `About ${mark.file}:${mark.line}: ${question}`;
		if (/[\x00-\x1f\x7f-\x9f]/.test(prompt)) {
			throw new Error('The file name or question contains a control character.');
		}
		let terminal = this.terminals.get(session.id);
		if (!terminal) {
			this.select(session.id);
			terminal = this.terminals.get(session.id);
		}
		if (!terminal) {
			throw new Error('The terminal has closed.');
		}
		await Promise.all([terminal.xtermReadyPromise, terminal.processReady]);
		const before = readDraft(mark.session);
		if (this.promptFor(mark, before).id !== session.id || terminal.isDisposed || terminal !== this.terminals.get(session.id)) {
			throw new Error('The terminal has closed.');
		}
		const pending = pendingSubmit(mark.session, before);
		const delivery = promiseWithResolvers<boolean>();
		const receipt: TerminalWrite = {
			canWrite: () => {
				const current = this.programs.sessions.find(one => one.id === session.id);
				const draft = readDraft(mark.session);
				return current?.session === mark.session && current.state === 'done' && current.isHere && current.since === session.since &&
					!terminal.isDisposed && terminal === this.terminals.get(session.id) &&
					draft?.state === 'empty' && draft.pending.length === 1 && draft.pending[0] === pending.id;
			},
			written: delivery.resolve,
		};
		this.sending.set(session.id, { prompt, receipt });
		let accepted = false;
		try {
			this.select(session.id);
			await terminal.sendText(prompt, true, true);
			// sendText returns once VS Code has queued input. Only the writer can confirm delivery.
			accepted = !this.sending.has(session.id) && await delivery.promise;
			if (!accepted) {
				throw new Error('Question delivery unconfirmed.');
			}
		} finally {
			this.sending.delete(session.id);
			pending.finish(accepted);
		}
	}

	/** Keep the list current without resetting the keyboard selection on every session update. */
	private async pickKind(token: CancellationToken): Promise<string | undefined> {
		type Choice = { id: string; label: string };
		const store = new DisposableStore();
		const picker = store.add(this.quickInput.createQuickPick<Choice>());
		let choices: Choice[] = [];
		picker.placeholder = 'New Session';
		const refresh = () => {
			const { kinds } = this.programs;
			if (kinds.length === choices.length && kinds.every(({ id, name }, i) => id === choices[i].id && name === choices[i].label)) {
				return;
			}
			const active = picker.activeItems[0]?.id;
			choices = kinds.map(({ id, name }) => ({ id, label: name }));
			picker.items = choices;
			if (active !== undefined) {
				picker.activeItems = choices.filter(item => item.id === active);
			}
		};
		try {
			refresh();
			store.add(eventOf(this.programs, refresh));
			return await new Promise<string | undefined>(resolve => {
				store.add(picker.onDidAccept(() => {
					const choice = picker.selectedItems[0];
					if (choice) {
						resolve(choice.id);
						picker.hide();
					}
				}));
				store.add(picker.onDidHide(() => resolve(undefined)));
				store.add(token.onCancellationRequested(() => picker.hide()));
				picker.show();
			});
		} finally {
			store.dispose();
		}
	}

	async start(kindId?: string): Promise<void> {
		if (this.launch || this.choosing || this._store.isDisposed || !this.isBodyVisible()) {
			return;
		}
		if (kindId === undefined && !this.programs.sessions.length) {
			this.update();
			return this.focusSession();
		}
		this.pendingFocus.clear();
		const choosing = new CancellationTokenSource();
		this.choosing = choosing;
		let kind: AgentKind | undefined;
		let command: string | undefined;
		try {
			kindId ??= await this.pickKind(choosing.token);
			kind = this.programs.kinds.find(one => one.id === kindId);
			if (!kind || choosing.token.isCancellationRequested) {
				return;
			}
			if (kind.askForCommand) {
				command = await this.quickInput.input({
					placeHolder: 'Command',
					validateInput: async value => this.programs.commandError(value),
				}, choosing.token);
				if (choosing.token.isCancellationRequested || !command || this.programs.commandError(command) ||
					!this.programs.kinds.some(one => one.id === kindId && one.askForCommand)) {
					return;
				}
			}
		} finally {
			choosing.dispose();
			this.choosing = undefined;
		}
		return this.launchKind(kind, command);
	}

	private async launchKind(kind: AgentKind, command?: string): Promise<void> {
		const launch = { progress: kind.askForCommand ? 'Starting command' : `Starting ${kind.name}`, typed: '' };
		this.launch = launch;
		this.update();
		this.message.focus();
		let id: number;
		try {
			id = await this.programs.start(kind.id, this.terminals.sizeOf(this.shown), text => {
				if (!this._store.isDisposed && this.launch === launch) {
					launch.progress = text;
					this.drawMessage();
				}
			}, command);
		} catch (error) {
			if (this._store.isDisposed) {
				return;
			}
			if (this.launch === launch) {
				this.launch = undefined;
				this.update();
			}
			// A process error can include the entire one-off command.
			this.notificationService.error(kind.askForCommand ? 'Command failed to start.'
				: `${kind.name} does not start: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		if (this._store.isDisposed) {
			return;
		}
		const session = this.programs.sessions.find(one => one.isHere && one.id === id);
		if (!session) {
			if (this.launch === launch) {
				this.launch = undefined;
				this.update();
			}
			this.notificationService.error('Session closed during startup.');
			return;
		}
		const key = session.session;
		if (key && session.state !== 'ended') {
			const draft = readDraft(key);
			if (launch.typed) {
				saveDraft(key, launch.typed.endsWith('\\') ? 'continued' : 'text', draft?.pending);
			} else if (!draft) {
				saveDraft(key, 'empty');
			}
		}
		// A click in an editor keeps the keyboard. A deliberate selection keeps its terminal on screen.
		if (this.launch === launch) {
			this.select(id, isAncestorOfActiveElement(this.message) && this.isBodyVisible());
		}
		if (launch.typed) {
			if (session.state === 'ended') {
				this.notificationService.error('Session ended before input was sent.');
				return;
			}
			try {
				await this.terminals.prepare(id).sendText(launch.typed, false);
			} catch {
				this.notificationService.error('Some input may be missing.');
				return;
			}
		} else if (session.state !== 'ended') {
			// The first attach starts the program, even when another session now has the screen.
			this.terminals.prepare(id);
		}
	}

	private async end(id: number): Promise<void> {
		const session = this.programs.sessions.find(one => one.id === id);
		if (!session) {
			return;
		}
		const { agent, label = agent, state } = session;
		const hasDraft = state !== 'ended' && (!session.session || !isEmptyPrompt(readDraft(session.session)));
		if (session.needsEndConfirmation || state === 'working' || hasDraft) {
			const message = state === 'working' ? `Ending this session interrupts ${label}.` : `Unsaved work in ${label} may be lost.`;
			const { confirmed } = await this.dialogService.confirm({ message, primaryButton: 'End Session' });
			if (!confirmed || !this.programs.sessions.some(one => one.id === id && one.session === session.session)) {
				return;
			}
		}
		await this.programs.end(id).catch(error => this.notificationService.error(error));
	}

	override focus(reason?: 'toggle' | 'focus', from = getActiveElement()): void {
		// VS Code's own focus command calls this directly, even when the view is already open.
		if (!this.hasFocus) {
			this.origin = isHTMLElement(from) && from.isConnected && from !== from.ownerDocument.body &&
				!from.closest('.quick-input-widget, .agent-button') ? from : null;
		}
		this.focusSession(reason);
	}

	private focusSession(reason?: 'toggle' | 'focus'): void {
		super.focus();
		this.pendingFocus.clear();
		// Opening from the title shows progress. Only the toggle resumes typing.
		if (this.launch && reason) {
			(reason === 'toggle' ? this.message : this.surface).focus();
			return;
		}
		const terminal = this.launch ? undefined : this.terminals.get(this.shown);
		if (terminal) {
			const target = getActiveElement();
			const waiting = watchFocus();
			this.pendingFocus.value = waiting;
			waiting.add(this.onDidChangeBodyVisibility(() => waiting.dispose()));
			waiting.add(terminal.onDisposed(() => waiting.dispose()));
			void terminal.xtermReadyPromise.then(xterm => {
				if (waiting.isDisposed) {
					return;
				}
				waiting.dispose();
				if (xterm && terminal === this.terminals.get(this.shown) && !terminal.isDisposed && this.isBodyVisible() && !this.launch && target === getActiveElement()) {
					terminal.focus(true);
				}
			}, error => {
				waiting.dispose();
				onUnexpectedError(error);
			});
		} else {
			// eslint-disable-next-line no-restricted-syntax
			this.message.querySelector('button')?.focus();
		}
	}

	returnFocus(): boolean {
		this.pendingFocus.clear();
		const origin = this.origin;
		this.origin = undefined;
		if (origin === undefined) {
			return false;
		}
		if (origin?.isConnected && origin.checkVisibility()) {
			origin.focus();
		}
		// A closed or hidden origin must not leave the next key in a terminal or file.
		if (this.hasFocus && (this.launch || this.shown !== undefined)) {
			const row = !this.launch && this.shown !== undefined ? this.rows.get(this.shown)?.element : undefined;
			// The progress message itself would queue input for the starting session.
			(row?.isConnected && row.checkVisibility() ? row : this.surface).focus();
		}
		return true;
	}

	/** As Alt+Enter, which all of them know. */
	newLine(): void {
		void this.terminals.get(this.shown)?.sendText('\x1b\r', false);
	}

	get hasFocus(): boolean {
		return isAncestorOfActiveElement(this.element);
	}
}

/** A line of the list. It stays the same element, so that a click is never lost. */
class Row extends DisposableStore {

	readonly element = $('.session', { role: 'option', tabindex: '0' });
	private readonly sign = append(this.element, $('span.sign'));
	private readonly project = append(this.element, $('b'));
	private readonly text = append(this.element, $('span.text'));
	private readonly name = append(this.text, $('span.name'));
	private readonly detail = append(this.text, $('span'));
	private readonly time = append(this.element, $('span.time'));
	readonly end = append(this.element, $(`a.end${ThemeIcon.asCSSSelector(Codicon.close)}`, { role: 'button' }));
	session: AgentSession | undefined;

	update(session: AgentSession, isShown: boolean): void {
		this.session = session;
		const { label = session.agent, exitCode } = session;
		const text = textOf(session, isShown);
		this.element.classList.toggle('shown', isShown);
		this.element.dataset.state = session.state;
		if (exitCode === undefined) {
			delete this.element.dataset.exitCode;
		} else {
			this.element.dataset.exitCode = String(exitCode);
		}
		const action = session.state === 'ended' && !session.needsEndConfirmation ? 'Close' : 'End';
		this.end.title = `${action} ${label}`;
		this.end.setAttribute('aria-label', this.end.title);
		const name = [label, session.project, text].filter(Boolean).join(', ');
		const shortcuts = [`${action} Session (${isMacintosh ? 'Cmd+Backspace' : 'Delete'})`];
		if (!session.isHere) {
			shortcuts.push(`Open ${session.standaloneContainer ? 'Container' : 'Environment'} (${isMacintosh ? 'Cmd' : 'Ctrl'}+Enter)`);
		}
		this.element.title = [name, ...shortcuts].join('\n');
		this.element.setAttribute('aria-label', name);
		this.element.ariaDescription = shortcuts.join(', ');
		this.element.setAttribute('aria-selected', String(isShown));
		this.sign.className = classOfSign(session);
		this.project.textContent = session.project;
		this.name.textContent = label;
		this.detail.textContent = text ? ` · ${text}` : '';
		this.text.classList.toggle('unseen', session.state === 'done' && !seen.has(keyOf(session)));
		this.time.textContent = timeOf(session);
	}
}

/** Terminals started or viewed here. VS Code does not have them in its own list. */
class Terminals extends Disposable {

	private readonly all = new Map<number, ITerminalInstance>();
	private visible: ITerminalInstance | undefined;

	constructor(private readonly instantiationService: IInstantiationService) {
		super();
	}

	get(id: number | undefined): ITerminalInstance | undefined {
		return id === undefined ? undefined : this.all.get(id);
	}

	/** New ones get the size of one that is there, so that their program draws only once. */
	sizeOf(id: number | undefined): { columns: number; rows: number } | undefined {
		const terminal = this.get(id) ?? [...this.all.values()].at(-1);
		return terminal?.cols ? { columns: terminal.cols, rows: terminal.rows } : undefined;
	}

	prepare(id: number): ITerminalInstance {
		let terminal = this.all.get(id);
		if (!terminal) {
			terminal = this.instantiationService.invokeFunction(accessor => attachTo(id, accessor));
			this.all.set(id, terminal);
			// Somebody has closed it with a command of VS Code.
			terminal.onDisposed(gone => {
				if (this.all.get(id) === gone) {
					this.all.delete(id);
				}
			});
		}
		return terminal;
	}

	show(id: number, screen: HTMLElement): void {
		const terminal = this.prepare(id);
		if (this.visible !== terminal) {
			this.hide();
		}
		this.visible = terminal;
		terminal.attachToElement(screen);
		terminal.setVisible(true);
	}

	hide(): void {
		this.visible?.setVisible(false);
		this.visible?.detachFromElement();
		this.visible = undefined;
	}

	/** Forgets all others. */
	keep(ids: number[]): void {
		for (const [id, terminal] of this.all) {
			if (!ids.includes(id)) {
				this.all.delete(id);
				if (this.visible === terminal) {
					this.hide();
				}
				// The program goes on, if it still runs.
				terminal.detachProcessAndDispose(TerminalExitReason.Extension);
			}
		}
	}

	override dispose(): void {
		this.keep([]);
		super.dispose();
	}
}

type DraftState = 'empty' | 'text' | 'continued';
interface Draft {
	state: DraftState;
	pending: string[];
}

function isEmptyPrompt(draft: Draft | undefined): boolean {
	return draft?.state === 'empty' && draft.pending.length === 0;
}

/** Windows can submit out of order while another Enter waits for a snapshot. */
function pendingSubmit(key: string, before: Draft | undefined) {
	const id = generateUuid();
	saveDraft(key, 'empty', [...(before?.pending ?? []), id]);
	return {
		id,
		finish(accepted: boolean) {
			const current = readDraft(key);
			if (current?.pending.includes(id)) {
				const state = !accepted && current.state === 'empty' ? 'text' : current.state;
				saveDraft(key, state, current.pending.filter(one => one !== id));
			}
		},
	};
}

/** Every project window can type in the same terminal. Store only its prompt state, never its text. */
function readDraft(session: string): Draft | undefined {
	try {
		const [state, ...pending] = mainWindow.localStorage.getItem(`${VIEW}.draft.${session}`)?.split(':') ?? [];
		return state === 'empty' || state === 'text' || state === 'continued' ? { state, pending } : undefined;
	} catch {
		return undefined;
	}
}

function saveDraft(session: string, state: DraftState | undefined, pending: string[] = []): void {
	const key = `${VIEW}.draft.${session}`;
	try {
		// A failed write must not leave an old empty flag. Missing flags require confirmation.
		mainWindow.localStorage.removeItem(key);
		if (state !== undefined) {
			mainWindow.localStorage.setItem(key, [state, ...pending].join(':'));
		}
	} catch {
		// With storage disabled every prompt is unknown.
	}
}

/**
 * Tracks whether a person has typed, pasted, or recalled history in the terminal since the last Enter,
 * without reading the screen of the program.
 */
function recordTerminalInput(state: DraftState | undefined, data: string): DraftState | undefined {
	if (!data) {
		return state;
	}
	// Bracketed paste inserts text (possibly multi-line) without submitting.
	if (data.includes('\x1b[200~') || data.includes('\x1b[201~')) {
		const pasted = data.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', '');
		return !pasted ? state : pasted.endsWith('\\') ? 'continued' : 'text';
	}
	// Shift+Enter / Alt+Enter adds a newline to the prompt rather than sending it.
	if (data === '\x1b\r' || data === '\x1b\n' || /^\x1b\[13;[2-9]\d*u$/.test(data)) {
		return 'text';
	}
	// Kitty plain Enter submits (unless continuing a trailing backslash).
	if (data === '\x1b[13u' || data === '\x1b[13;1u') {
		return state === 'continued' ? 'text' : 'empty';
	}
	// Up arrow and Ctrl+P recall a previous prompt into the input box.
	if (data === '\x1b[A' || data === '\x1bOA' || data === '\x10') {
		return 'text';
	}
	// Strip terminal query replies, focus/mouse reports, and cursor-movement escape sequences.
	const plain = data
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
		.replace(/\x1b[PX^_][^\x1b]*\x1b\\/g, '')
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
		.replace(/\x1bO[@-~]/g, '')
		.replace(/\x1b[@-Z\\-_]/g, '');
	for (const ch of plain) {
		if (ch === '\r' || ch === '\n') {
			state = state === 'continued' ? 'text' : 'empty';
		} else if (ch === '\x10' || ((ch === '\x7f' || ch === '\x08') && state === 'continued')) {
			state = 'text';
		} else if (!/[\x00-\x1f\x7f-\x9f]/.test(ch)) {
			state = ch === '\\' ? 'continued' : 'text';
		}
	}
	return state;
}

function attachTo(id: number, accessor: ServicesAccessor): ITerminalInstance {
	const terminalService = accessor.get(ITerminalService);
	const terminal = accessor.get(ITerminalInstanceService).createInstance({
		attachPersistentProcess: { id, pid: 0, title: 'Agent', titleSource: TitleEventSource.Api, cwd: '', hasChildProcesses: false, fixedDimensions: undefined, environmentVariableCollections: undefined, shellIntegrationNonce: '' },
		// The row says how it has ended, and its last screen stays.
		waitOnExit: true,
	}, TerminalLocation.Panel);
	// Commands such as Paste are for the terminal that had the keyboard last.
	terminal.onDidFocus(() => (terminalService as unknown as { _evaluateActiveInstance(host: object, terminal: ITerminalInstance | undefined): void })._evaluateActiveInstance(ourTerminals, terminal));
	terminal.onDisposed(() => (terminalService as unknown as { _evaluateActiveInstance(host: object, terminal: ITerminalInstance | undefined): void })._evaluateActiveInstance(ourTerminals, undefined));
	return terminal;
}

/** VS Code asks each place that has terminals which one is active there. */
const ourTerminals = {};

/** What somebody has looked at. A new end of the work is something new. */
const seen = new Set<string>();
const onLook = new Emitter<void>();
const keyOf = ({ id, since }: AgentSession): string => `${id} ${since}`;

function look(session: AgentSession): void {
	if (!seen.has(keyOf(session))) {
		seen.add(keyOf(session));
		onLook.fire();
	}
}

function classOfSign({ state, exitCode }: AgentSession): string {
	if (state === 'ended' && exitCode === 0) {
		return `sign done ${ThemeIcon.asClassName(Codicon.check)}`;
	}
	const icon = { new: undefined, working: undefined, asks: Codicon.question, done: Codicon.check, error: Codicon.error, ended: Codicon.error }[state];
	return `sign ${state} ${icon ? ThemeIcon.asClassName(icon) : ''}`;
}

function textOf({ state, title, text }: AgentSession, isShown: boolean): string {
	switch (state) {
		case 'new': return '';
		// Its terminal says what it does.
		case 'working': return (isShown ? title || text : text || title) || 'Working';
		case 'asks': return text || 'Question';
		case 'done': return title || text || 'Completed';
		case 'error': return text || 'Error';
		case 'ended': return text || 'Exited';
	}
}

function timeOf({ state, since, took }: AgentSession): string {
	if (state === 'new' || state === 'error' || state === 'ended' || since === undefined) {
		return '';
	}
	return state === 'done' && took !== undefined ? duration(took) : duration(Date.now() - since);
}

function duration(ms: number): string {
	const seconds = Math.max(Math.round(ms / 1000), 0);
	return seconds < 60 ? `${seconds} s` : seconds < 3600 ? `${Math.floor(seconds / 60)} min` : `${Math.floor(seconds / 3600)} h`;
}

function eventOf(target: EventTarget, listener: () => void): { dispose(): void } {
	target.addEventListener('change', listener);
	return { dispose: () => target.removeEventListener('change', listener) };
}

/** A later click wins even when it left the same editor element focused. */
function watchFocus(): DisposableStore {
	const waiting = new DisposableStore();
	const cancel = () => waiting.dispose();
	waiting.add(addDisposableListener(mainWindow, EventType.KEY_DOWN, cancel, true));
	waiting.add(addDisposableListener(mainWindow, EventType.POINTER_DOWN, cancel, true));
	waiting.add(addDisposableListener(mainWindow, EventType.BLUR, cancel));
	return waiting;
}

/** Opens the panel, and makes room for it. */
async function openPanel(accessor: ServicesAccessor, purpose: 'toggle' | 'focus' | 'command' = 'command'): Promise<AgentsView | null> {
	const layoutService = accessor.get(IWorkbenchLayoutService);
	const storageService = accessor.get(IStorageService);
	const viewsService = accessor.get(IViewsService);
	const active = getActiveElement();
	const view = viewsService.getViewWithId<AgentsView>(VIEW);
	// Keep the originating sidebar control mounted for the return shortcut.
	const moveFocus = purpose !== 'command';
	const fromSidebar = moveFocus && layoutService.hasFocus(Parts.SIDEBAR_PART);
	const isOpening = !viewsService.isViewVisible(VIEW);
	// Hiding Explorer moves focus to the editor. For a focus request, finish the layout first.
	const waiting = moveFocus ? watchFocus() : undefined;
	// VS Code reports a new pane as hidden when registering it, before showing it.
	let registered = !!view;
	waiting?.add(viewsService.onDidChangeViewVisibility(({ id, visible }) => {
		if (id === VIEW) {
			if (registered && !visible) {
				waiting.dispose();
			}
			registered = true;
		}
	}));
	let opened: AgentsView | null;
	try {
		opened = await viewsService.openView<AgentsView>(VIEW, purpose === 'command');
		if (waiting && (waiting.isDisposed || !opened?.isBodyVisible() || viewsService.getActiveViewWithId(VIEW) !== opened)) {
			return opened;
		}
	} finally {
		waiting?.dispose();
	}
	if (isOpening) {
		const { height } = layoutService.getSize(Parts.AUXILIARYBAR_PART);
		const all = layoutService.mainContainerDimension.width;
		// What somebody has dragged stays.
		if (!storageService.getBoolean(`${VIEW}.isSized`, StorageScope.WORKSPACE, false)) {
			storageService.store(`${VIEW}.isSized`, true, StorageScope.WORKSPACE, StorageTarget.MACHINE);
			layoutService.setSize(Parts.AUXILIARYBAR_PART, { width: all >= WIDTH.isWideFrom ? WIDTH.wide : WIDTH.usual, height });
		}
		const taken = layoutService.getSize(Parts.AUXILIARYBAR_PART).width + layoutService.getSize(Parts.SIDEBAR_PART).width;
		// Hiding Explorer can schedule focus back to a lower terminal, even after the
		// Agent has the keyboard. Leave Explorer alone when there is no editor to widen.
		const widen = purpose === 'command' || layoutService.isVisible(Parts.EDITOR_PART, mainWindow);
		if (widen && !fromSidebar && layoutService.isVisible(Parts.SIDEBAR_PART) && all - taken < MIDDLE) {
			if (moveFocus && layoutService.hasFocus(Parts.PANEL_PART) && isHTMLElement(active)) {
				active.blur();
			}
			layoutService.setPartHidden(true, Parts.SIDEBAR_PART);
			hasHiddenExplorer = true;
		}
	}
	if (moveFocus) {
		opened?.focus(purpose, active);
	}
	return opened;
}

/** The explorer comes back when the panel closes. */
let hasHiddenExplorer = false;

function registerActions(): void {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id: FOCUS,
				title: { value: 'Toggle Agent Focus', original: 'Toggle Agent Focus' },
				f1: true,
				keybinding: {
					weight: KeybindingWeight.WorkbenchContrib + 50,
					primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyI,
					mac: { primary: KeyMod.CtrlCmd | KeyMod.WinCtrl | KeyCode.KeyI },
				},
			});
		}
		async run(accessor: ServicesAccessor): Promise<void> {
			const editorService = accessor.get(IEditorService);
			const view = accessor.get(IViewsService).getActiveViewWithId<AgentsView>(VIEW);
			if (!view?.hasFocus) {
				await openPanel(accessor, 'toggle');
			} else if (!view.returnFocus()) {
				editorService.activeEditorPane?.focus();
			}
		}
	});
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id: NEW_LINE,
				title: { value: 'Insert New Line', original: 'Insert New Line' },
				keybinding: { weight: KeybindingWeight.WorkbenchContrib + 50, primary: KeyMod.Shift | KeyCode.Enter, when: ContextKeyExpr.and(FocusedViewContext.isEqualTo(VIEW), TerminalContextKeys.focus) },
			});
		}
		run(accessor: ServicesAccessor): void {
			accessor.get(IViewsService).getActiveViewWithId<AgentsView>(VIEW)?.newLine();
		}
	});
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id: NEW,
				title: { value: 'New Agent Session', original: 'New Agent Session' },
				tooltip: 'New Session',
				icon: Codicon.add,
				f1: true,
				menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', VIEW), group: 'navigation', order: 1 },
			});
		}
		async run(accessor: ServicesAccessor, kind?: unknown): Promise<void> {
			const active = accessor.get(IViewsService).getActiveViewWithId<AgentsView>(VIEW);
			const view = active?.isBodyVisible() ? active : await openPanel(accessor);
			await view?.start(typeof kind === 'string' ? kind : undefined);
		}
	});
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id: 'cauldron.agents.access',
				title: { value: 'Access…', original: 'Access…' },
				menu: { id: MenuId.ViewTitle, when: ContextKeyExpr.equals('view', VIEW), group: '1_access' },
			});
		}
		run(accessor: ServicesAccessor): unknown {
			return accessor.get(ICommandService).executeCommand(ACCESS);
		}
	});
}

/** Opens the Agent view and shows the most urgent state across sessions. */
class AgentButton extends Disposable {

	static readonly ID = 'chromeExtension.agentButton';

	constructor(
		@IWorkbenchLayoutService private readonly layoutService: IWorkbenchLayoutService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IViewsService viewsService: IViewsService,
		@IKeybindingService keybindingService: IKeybindingService,
	) {
		super();
		// eslint-disable-next-line no-restricted-syntax
		const right = layoutService.getContainer(mainWindow, Parts.TITLEBAR_PART)?.querySelector<HTMLElement>('.titlebar-right');
		if (!programs || !right) {
			return;
		}
		const button = append(right, $('button.agent-button', { title: keybindingService.appendKeybinding(TITLE, FOCUS) }));
		append(button, $(`span${ThemeIcon.asCSSSelector(Codicon.agent)}`, { 'aria-hidden': 'true' }));
		append(button, $('span.name')).textContent = TITLE;
		const state = append(button, $('span.sign', { 'aria-hidden': 'true' }));
		const update = () => {
			const { sessions } = programs!;
			// A question is more urgent than work, and that is more than something that is done.
			const important = sessions.find(({ state }) => state === 'asks') ?? sessions.find(({ state }) => state === 'working') ?? sessions.find(session => session.state === 'done' && !seen.has(keyOf(session)));
			state.className = important ? classOfSign(important) : 'sign';
			button.dataset.state = important?.state ?? '';
			button.ariaDescription = important?.state === 'asks' ? 'Question'
				: important?.state === 'working' ? 'Working'
				: important?.state === 'done' ? 'Done' : null;
			button.setAttribute('aria-expanded', String(viewsService.isViewVisible(VIEW)));
		};
		this._register(eventOf(programs, update));
		this._register(onLook.event(update));
		this._register(viewsService.onDidChangeViewVisibility(({ id, visible }) => {
			if (id !== VIEW) {
				return;
			}
			update();
			if (!visible && hasHiddenExplorer) {
				hasHiddenExplorer = false;
				this.layoutService.setPartHidden(false, Parts.SIDEBAR_PART);
			}
		}));
		// Keep the previous field focused until openPanel records where to return.
		this._register(addDisposableListener(button, EventType.MOUSE_DOWN, event => {
			if (event.button === 0 && !viewsService.isViewVisible(VIEW)) {
				event.preventDefault();
			}
		}));
		this._register(addDisposableListener(button, 'click', async () => {
			if (viewsService.isViewVisible(VIEW)) {
				viewsService.closeView(VIEW);
			} else {
				await instantiationService.invokeFunction(openPanel, 'focus');
			}
		}));
		update();
	}
}

function clockTime(at: number): string {
	const date = new Date(at);
	return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

// Before that, there is no title bar.
registerWorkbenchContribution2(AgentButton.ID, AgentButton, WorkbenchPhase.AfterRestored);
