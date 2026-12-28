// The keys of installed extensions. While somebody writes in a file that extensions do not see, their keys do not apply:
// they could do nothing there, and would take the key away from VS Code. They would also know what is written.

import { Disposable, DisposableMap, DisposableStore } from '../../../base/common/lifecycle.js';
import type { URI } from '../../../base/common/uri.js';
import type { ICodeEditor } from '../../../editor/browser/editorBrowser.js';
import { ICodeEditorService } from '../../../editor/browser/services/codeEditorService.js';
import { ContextKeyExpr, IContextKeyService, RawContextKey } from '../../../platform/contextkey/common/contextkey.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../workbench/common/contributions.js';

/** An extension cannot change this one: see `setContext` in reach.ts. */
const WRITES_ELSEWHERE = new RawContextKey<boolean>('cauldron.writesElsewhere', false);

/** Until there is a host, nobody can say which files its extensions will see. */
let sees: (uri: URI) => boolean = () => false;
let update = () => { };

/** Tells which files the extensions see. */
export function keysApply(value: (uri: URI) => boolean): void {
	sees = value;
	update();
}

interface Key { when?: unknown; key?: unknown; mac?: unknown; linux?: unknown; win?: unknown }
/** Keys with one of these write nothing. Alt does, on a Mac. */
const COMMAND_KEY = /\b(ctrl|cmd|meta|win)\+/i;
const WITHOUT_TEXT = /^((shift|alt)\+)*\[?(escape|enter|tab|backspace|delete|insert|home|end|page_?(up|down)|(arrow)?(left|right|up|down)|f\d+)\]?$/i;
const isWritten = (key: unknown): boolean => {
	const first = typeof key === 'string' ? key.trim().split(/\s+/)[0] : '';
	return !!first && !COMMAND_KEY.test(first) && !WITHOUT_TEXT.test(first);
};

/** The condition of an extension's key, and ours. Joined as conditions, not as texts: a text could have an "or" in it. */
export function whenKeyApplies({ when, key, mac, linux, win }: Key): string {
	const wanted = typeof when === 'string' ? ContextKeyExpr.deserialize(when) : undefined;
	// A letter in any other field could be one of a password.
	const inText = [key, mac, linux, win].some(isWritten) ? ContextKeyExpr.deserialize('editorTextFocus || !inputFocus') : undefined;
	return ContextKeyExpr.and(wanted, WRITES_ELSEWHERE.negate(), inText)!.serialize();
}

class KeysOfInstalled extends Disposable {

	static readonly ID = 'cauldron.keysOfInstalled';

	private readonly editors = this._register(new DisposableMap<ICodeEditor>());

	constructor(@ICodeEditorService editorService: ICodeEditorService, @IContextKeyService contextKeyService: IContextKeyService) {
		super();
		const writesElsewhere = WRITES_ELSEWHERE.bindTo(contextKeyService);
		update = () => {
			const uri = editorService.getFocusedCodeEditor()?.getModel()?.uri;
			writesElsewhere.set(!!uri && !sees(uri));
		};
		const follow = (editor: ICodeEditor) => {
			const events = new DisposableStore();
			for (const event of [editor.onDidFocusEditorWidget, editor.onDidFocusEditorText, editor.onDidBlurEditorWidget, editor.onDidChangeModel]) {
				events.add(event(update));
			}
			this.editors.set(editor, events);
		};
		editorService.listCodeEditors().forEach(follow);
		this._register(editorService.onCodeEditorAdd(follow));
		this._register(editorService.onCodeEditorRemove(editor => this.editors.deleteAndDispose(editor)));
		update();
	}
}

registerWorkbenchContribution2(KeysOfInstalled.ID, KeysOfInstalled, WorkbenchPhase.BlockStartup);
