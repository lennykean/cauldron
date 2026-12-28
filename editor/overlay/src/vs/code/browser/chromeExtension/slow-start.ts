// A debugger can need minutes before it answers, because some build the program first, and a browser is no fast computer
// for that. VS Code shows nothing until then: no toolbar, and not what the debugger writes. So after a moment, somebody
// sees here that it works, on what, and can end it. This is for every debugger.

import { Event } from '../../../base/common/event.js';
import { Disposable, DisposableStore } from '../../../base/common/lifecycle.js';
import { removeAnsiEscapeCodes } from '../../../base/common/strings.js';
import { localize } from '../../../nls.js';
import { IConfigurationService } from '../../../platform/configuration/common/configuration.js';
import { IProgressService, ProgressLocation } from '../../../platform/progress/common/progress.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';
import { getReplView } from '../../../workbench/contrib/debug/browser/repl.js';
import { IDebugConfiguration, IDebugService, IDebugSession, REPL_VIEW_ID } from '../../../workbench/contrib/debug/common/debug.js';
import { IViewsService } from '../../../workbench/services/views/common/viewsService.js';

/** In milliseconds. Most are there before that. */
const PATIENCE = 3000;

class SlowStart extends Disposable {

	static readonly ID = 'chromeExtension.slowStart';

	constructor(
		@IDebugService private readonly debug: IDebugService,
		@IConfigurationService private readonly configuration: IConfigurationService,
		@IProgressService private readonly progress: IProgressService,
		@IViewsService private readonly views: IViewsService,
	) {
		super();
		this._register(debug.onWillNewSession(session => this.watch(session)));
	}

	private watch(session: IDebugSession): void {
		const store = this._register(new DisposableStore());
		const isThere = new Promise<void>(resolve => {
			store.add(Event.filter(this.debug.onDidNewSession, one => one === session, store)(() => resolve()));
			store.add(Event.filter(this.debug.onDidEndSession, ended => ended.session === session, store)(() => resolve()));
			store.add(session.onDidEndAdapter(() => resolve()));
		});
		const patience = setTimeout(() => this.tell(session, isThere, store), PATIENCE);
		void isThere.then(() => {
			clearTimeout(patience);
			this._store.delete(store);
		});
	}

	private tell(session: IDebugSession, isThere: Promise<void>, store: DisposableStore): void {
		// VS Code would open it as well, but only when the debugger has answered. Until then, it shows the program before.
		const opens = session.configuration.internalConsoleOptions ?? this.configuration.getValue<IDebugConfiguration>('debug').internalConsoleOptions;
		if (opens !== 'neverOpen') {
			void this.views.openView(REPL_VIEW_ID, false).then(() => getReplView(this.views)?.selectSession(session));
		}
		void this.progress.withProgress({
			location: ProgressLocation.Notification,
			title: localize('startsDebugger', "Starting to debug {0}", session.getLabel()),
			cancellable: true,
		}, progress => {
			const news = () => progress.report({ message: newestLine(session) });
			store.add(session.onDidChangeReplElements(news));
			news();
			return isThere;
		}, () => void this.debug.stopSession(session));
	}
}

/** What the debugger has written last, for example what it builds. */
function newestLine(session: IDebugSession): string | undefined {
	const text = session.getReplElements().slice(-5).map(one => one.toString()).join('\n');
	return removeAnsiEscapeCodes(text).split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1);
}

registerWorkbenchContribution2(SlowStart.ID, SlowStart, WorkbenchPhase.AfterRestored);
