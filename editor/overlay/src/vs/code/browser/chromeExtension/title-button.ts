// A button at the left of the title bar. It says what the window is about, and leads to other things that it could
// be about.

import './title-button.css';
import { $, addDisposableListener, append } from '../../../base/browser/dom.js';
import { mainWindow } from '../../../base/browser/window.js';
import { Codicon } from '../../../base/common/codicons.js';
import { Emitter } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../base/common/themables.js';
import { ICommandService } from '../../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../../platform/contextkey/common/contextkey.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { IWorkbenchLayoutService, Parts } from '../../../workbench/services/layout/browser/layoutService.js';
import { ITitleService } from '../../../workbench/services/title/browser/titleService.js';

interface TitleButtonOptions {
	name: string;
	tooltip: string;
	command: string;
}

/** The button, status bar and window title follow the same name while the editor stays open. */
class Indicator {
	private readonly changed = new Emitter<void>();
	readonly onDidChange = this.changed.event;

	constructor(public label: string, readonly tooltip: string, readonly command: string) { }

	rename(name: string): void {
		this.label = name;
		this.changed.fire();
	}
}

let indicator: Indicator | undefined;

/** Has to be called before VS Code starts. */
export function setTitleButton({ name, tooltip, command }: TitleButtonOptions): Indicator {
	indicator = new Indicator(name, tooltip, command);
	return indicator;
}

class TitleButton extends Disposable {

	static readonly ID = 'chromeExtension.titleButton';

	constructor(
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
		@ICommandService commandService: ICommandService,
		@ITitleService titleService: ITitleService,
		@IContextKeyService context: IContextKeyService,
	) {
		super();
		const place = indicator;
		if (!place) {
			return;
		}
		const key = context.createKey('cauldron.place', place.label);
		titleService.registerVariables([{ name: 'cauldronPlace', contextKey: 'cauldron.place' }]);
		this._register(place.onDidChange(() => key.set(place.label)));
		// eslint-disable-next-line no-restricted-syntax
		const left = layoutService.getContainer(mainWindow, Parts.TITLEBAR_PART)?.querySelector<HTMLElement>('.titlebar-left');
		if (!left) {
			return;
		}
		const { tooltip, command } = place;
		const button = append(left, $('button.title-button', { title: tooltip, 'aria-haspopup': 'true' }));
		const name = append(button, $('span.name'));
		name.textContent = place.label;
		this._register(place.onDidChange(() => name.textContent = place.label));
		append(button, $(`span${ThemeIcon.asCSSSelector(Codicon.chevronDown)}`));
		this._register(addDisposableListener(button, 'click', () => commandService.executeCommand(command)));
	}
}

// Before that, there is no title bar.
registerWorkbenchContribution2(TitleButton.ID, TitleButton, WorkbenchPhase.AfterRestored);
