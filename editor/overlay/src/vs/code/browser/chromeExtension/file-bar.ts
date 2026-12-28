// A line above the text of a file: what is not normal about it, such as who else can read it, and what one can do. An
// extension knows that, and says it for all files at once.

import './file-bar.css';
import { $, append, clearNode } from '../../../base/browser/dom.js';
import { Button } from '../../../base/browser/ui/button/button.js';
import { Emitter } from '../../../base/common/event.js';
import { Disposable, DisposableStore } from '../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../base/common/themables.js';
import { ICodeEditor } from '../../../editor/browser/editorBrowser.js';
import { EditorContributionInstantiation, registerEditorContribution } from '../../../editor/browser/editorExtensions.js';
import { IEditorContribution } from '../../../editor/common/editorCommon.js';
import { CommandsRegistry, ICommandService } from '../../../platform/commands/common/commands.js';
import { INotificationService } from '../../../platform/notification/common/notification.js';
import { defaultButtonStyles } from '../../../platform/theme/browser/defaultStyles.js';

interface FileBar {
	/** One of VS Code's icons, such as `lock`. */
	icon: string;
	text: string;
	buttons: { label: string; command: string; args?: unknown[] }[];
}

const HEIGHT = 34;

/** By the address of the file. */
let bars = new Map<string, FileBar>();
const onDidChange = new Emitter<void>();

/** Takes the place of all bars from before. */
CommandsRegistry.registerCommand('_editor.setFileBars', (_, next: Record<string, FileBar>) => {
	bars = new Map(Object.entries(next));
	onDidChange.fire();
});

class FileBarAbove extends Disposable implements IEditorContribution {

	static readonly ID = 'editor.contrib.fileBar';

	private readonly element = $('div.file-bar', { role: 'note' });
	private readonly buttons = this._register(new DisposableStore());
	/** What is there now, so that a button keeps the keyboard when nothing has changed. */
	private shown = '';

	constructor(private readonly editor: ICodeEditor, @ICommandService private readonly commandService: ICommandService, @INotificationService private readonly notificationService: INotificationService) {
		super();
		this._register(editor.onDidChangeModel(() => this.update()));
		this._register(onDidChange.event(() => this.update()));
		this.update();
	}

	private update(): void {
		const uri = this.editor.getModel()?.uri;
		const bar = this.editor.isSimpleWidget ? undefined : uri && bars.get(uri.toString());
		const now = bar ? JSON.stringify(bar) : '';
		if (now === this.shown) {
			return;
		}
		this.shown = now;
		this.buttons.clear();
		clearNode(this.element);
		if (!bar) {
			this.editor.setBanner(null, 0);
			return;
		}
		append(this.element, $(`span${ThemeIcon.asCSSSelector(ThemeIcon.fromId(bar.icon))}`));
		append(this.element, $('span.text', { title: bar.text })).textContent = bar.text;
		for (const { label, command, args = [] } of bar.buttons) {
			const button = this.buttons.add(new Button(this.element, { ...defaultButtonStyles, secondary: true, small: true }));
			button.label = label;
			this.buttons.add(button.onDidClick(() => this.commandService.executeCommand(command, ...args).catch(error => this.notificationService.error(error))));
		}
		this.editor.setBanner(this.element, HEIGHT);
	}
}

registerEditorContribution(FileBarAbove.ID, FileBarAbove, EditorContributionInstantiation.AfterFirstRender);
