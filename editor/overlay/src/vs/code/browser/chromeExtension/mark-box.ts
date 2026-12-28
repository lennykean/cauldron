// The extension follows the marks as the file changes. The workbench puts a question below the one
// that somebody went to, without moving the keyboard from the terminal.
import './mark-box.css';
import { $, addDisposableListener, append, EventType, isAncestorOfActiveElement } from '../../../base/browser/dom.js';
import { Codicon } from '../../../base/common/codicons.js';
import { Emitter } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../base/common/themables.js';
import { ICodeEditor, IOverlayWidget, IViewZone } from '../../../editor/browser/editorBrowser.js';
import { EditorContributionInstantiation, registerEditorContribution } from '../../../editor/browser/editorExtensions.js';
import { IEditorContribution } from '../../../editor/common/editorCommon.js';
import { CommandsRegistry, ICommandService } from '../../../platform/commands/common/commands.js';
import { IInstantiationService } from '../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../platform/notification/common/notification.js';
import { AgentMark } from './agent-programs.js';

type Send = (instantiation: IInstantiationService, mark: AgentMark, question: string) => Promise<void>;
type FocusTarget = 'previous' | 'next' | 'field';
let send: Send;
let current: AgentMark | undefined;
let restoreFocus: FocusTarget | undefined;
const changed = new Emitter<void>();
const visibility = new Emitter<void>();
const boxes = new Set<MarkBox>();
/** A new extension host can give the same answer number to a different session. */
const drafts = new Map<number, Map<string, string>>();
const draftKey = (mark: AgentMark) => `${mark.session}:${mark.number}`;

export const onMarkBoxVisibilityChanged = visibility.event;
export function isMarkBoxBusy(): boolean {
	return [...boxes].some(box => box.isBusy);
}
export function isMarkBoxVisible(): boolean {
	return [...boxes].some(box => box.isVisible);
}

export function registerMarkBox(ask: Send): void {
	send = ask;
	CommandsRegistry.registerCommand('_cauldron.showMark', (_, mark: AgentMark | undefined, answers: number[]) => {
		for (const id of drafts.keys()) {
			if (!answers.includes(id)) {
				drafts.delete(id);
			}
		}
		current = mark;
		changed.fire();
	});
	registerEditorContribution(MarkBox.ID, MarkBox, EditorContributionInstantiation.AfterFirstRender);
}

class MarkBox extends Disposable implements IEditorContribution {

	static readonly ID = 'editor.contrib.cauldronMark';

	private readonly overlay = $('.cauldron-mark-overlay');
	private readonly box = append(this.overlay, $('.cauldron-mark'));
	private readonly zone: IViewZone = {
		afterLineNumber: 0,
		heightInPx: 80,
		domNode: $('div'),
		onDomNodeTop: top => { this.overlay.style.top = `${top}px`; },
	};
	private readonly widget: IOverlayWidget = {
		getId: () => MarkBox.ID,
		getDomNode: () => this.overlay,
		getPosition: () => null,
	};
	private readonly number = append(this.box, $('b'));
	private readonly label = append(this.box, $('span.text'));
	private readonly place = append(this.box, $('span.place'));
	private readonly prevButton: HTMLButtonElement;
	private readonly nextButton: HTMLButtonElement;
	private readonly field: HTMLInputElement;
	private zoneId: string | undefined;
	private hasWidget = false;
	private shown: AgentMark | undefined;
	private sending = false;

	constructor(
		private readonly editor: ICodeEditor,
		@ICommandService private readonly commands: ICommandService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@INotificationService private readonly notifications: INotificationService,
	) {
		super();
		this.prevButton = this.button(Codicon.arrowUp, 'Previous Mark', 'previous');
		this.nextButton = this.button(Codicon.arrowDown, 'Next Mark', 'next');
		this.button(Codicon.close, 'Close', 'close');
		this.field = append(this.box, $('input', { type: 'text', title: 'Press Enter to send' }));
		this._register(addDisposableListener(this.box, EventType.MOUSE_DOWN, event => event.stopPropagation()));
		this._register(addDisposableListener(this.field, EventType.INPUT, () => {
			if (this.shown) {
				const { answer } = this.shown;
				const draft = drafts.get(answer) ?? new Map<string, string>();
				draft.set(draftKey(this.shown), this.field.value);
				drafts.set(answer, draft);
			}
		}));
		this._register(addDisposableListener(this.field, EventType.KEY_DOWN, event => {
			event.stopPropagation();
			if (event.isComposing) {
				return;
			}
			if (event.key === 'Escape') {
				this.editor.focus();
				void this.commands.executeCommand('cauldron.marks.close');
			} else if (event.key === 'Enter' && !event.repeat && this.shown && this.field.value.trim()) {
				event.preventDefault();
				void this.ask(this.shown);
			}
		}));
		this._register(editor.onDidChangeModel(() => {
			this.zoneId = undefined;
			this.shown = undefined;
			this.update();
		}));
		this._register(editor.onDidLayoutChange(() => this.resize()));
		this._register(changed.event(() => this.update()));
		boxes.add(this);
		this.update();
	}

	get isVisible(): boolean {
		return this.hasWidget;
	}

	get isBusy(): boolean {
		return this.hasWidget && (isAncestorOfActiveElement(this.box) || this.field.value.length > 0);
	}

	private button(icon: ThemeIcon, title: string, way: 'previous' | 'next' | 'close'): HTMLButtonElement {
		const button = append(this.box, $<HTMLButtonElement>(`button${ThemeIcon.asCSSSelector(icon)}`, { title, 'aria-label': title }));
		this._register(addDisposableListener(button, EventType.MOUSE_DOWN, event => event.preventDefault()));
		this._register(addDisposableListener(button, 'click', () => {
			if (way === 'close') {
				if (isAncestorOfActiveElement(this.box)) {
					this.editor.focus();
				}
				void this.commands.executeCommand('cauldron.marks.close');
				return;
			}
			const inAgent = !!this.box.ownerDocument.activeElement?.closest('.cauldron-agents');
			if (!inAgent) {
				restoreFocus = this.box.ownerDocument.activeElement === this.field ? 'field' : way;
			}
			void this.commands.executeCommand(`cauldron.marks.${way}`).then(() => {
				if (restoreFocus && this.hasWidget) {
					this.applyFocus(restoreFocus);
				}
			}).finally(() => {
				restoreFocus = undefined;
			});
		}));
		return button;
	}

	private applyFocus(target: FocusTarget): void {
		const element = target === 'field' ? this.field : target === 'previous' ? this.prevButton : this.nextButton;
		element.focus({ preventScroll: true });
	}

	private async ask(mark: AgentMark): Promise<void> {
		if (this.sending) {
			return;
		}
		this.sending = true;
		const value = this.field.value;
		try {
			await send(this.instantiation, mark, value.trim());
			const draft = drafts.get(mark.answer);
			if (draft?.get(draftKey(mark)) === value) {
				draft.delete(draftKey(mark));
			}
			if (this.shown?.answer === mark.answer && draftKey(this.shown) === draftKey(mark) && this.field.value === value) {
				this.field.value = '';
			}
			void this.commands.executeCommand('cauldron.marks.sent');
		} catch (error) {
			this.notifications.error(error);
		} finally {
			this.sending = false;
		}
	}

	private resize(): void {
		if (this.zoneId) {
			const info = this.editor.getLayoutInfo();
			this.overlay.style.left = `${info.contentLeft}px`;
			this.box.style.width = `${Math.max(0, info.contentWidth - 24)}px`;
			this.syncHeight();
		}
	}

	private syncHeight(): void {
		if (!this.zoneId) {
			return;
		}
		const measured = Math.ceil(this.overlay.offsetHeight);
		const height = Math.max(80, measured > 0 ? measured + 2 : 80);
		if (height !== this.zone.heightInPx) {
			this.zone.heightInPx = height;
			this.editor.changeViewZones(accessor => {
				if (this.zoneId) {
					accessor.layoutZone(this.zoneId);
				}
			});
		}
	}

	private update(): void {
		const uri = this.editor.getModel()?.uri;
		const mark = current && !this.editor.isSimpleWidget && uri?.scheme === 'file' && uri.path === current.path ? current : undefined;
		const previous = this.shown;
		this.shown = mark;
		if (!mark) {
			this.removeZone();
			return;
		}
		this.number.textContent = String(mark.number);
		this.label.textContent = this.label.title = mark.text;
		this.place.textContent = `${mark.at} of ${mark.count}`;
		this.field.placeholder = `Ask ${mark.agent}`;
		this.field.setAttribute('aria-label', this.field.placeholder);
		if (mark.answer !== previous?.answer || draftKey(mark) !== draftKey(previous)) {
			this.field.value = drafts.get(mark.answer)?.get(draftKey(mark)) ?? '';
		}
		if (this.zoneId && this.zone.afterLineNumber === mark.line) {
			this.syncHeight();
			if (restoreFocus) {
				this.applyFocus(restoreFocus);
				restoreFocus = undefined;
			}
			return;
		}
		this.zone.afterLineNumber = mark.line;
		this.editor.changeViewZones(accessor => {
			if (this.zoneId) {
				accessor.layoutZone(this.zoneId);
			} else {
				this.zoneId = accessor.addZone(this.zone);
			}
		});
		if (!this.hasWidget) {
			this.editor.addOverlayWidget(this.widget);
			this.hasWidget = true;
			visibility.fire();
		}
		this.resize();
		if (restoreFocus) {
			this.applyFocus(restoreFocus);
			restoreFocus = undefined;
		}
	}

	private removeZone(): void {
		const id = this.zoneId;
		if (id) {
			this.editor.changeViewZones(accessor => accessor.removeZone(id));
			this.zoneId = undefined;
		}
		if (this.hasWidget) {
			this.editor.removeOverlayWidget(this.widget);
			this.hasWidget = false;
			visibility.fire();
		}
	}

	override dispose(): void {
		boxes.delete(this);
		this.removeZone();
		super.dispose();
	}
}
