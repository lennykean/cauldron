// What the row of an extension in the list and its page say about how it runs here. A notification is soon gone, and
// afterwards an extension that fails looked as healthy as any other.

import { append, $, reset } from '../../../base/browser/dom.js';
import { renderIcon } from '../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../base/common/codicons.js';
import { localize } from '../../../nls.js';
import { EnablementState } from '../../../workbench/services/extensionManagement/common/extensionManagement.js';
import { failuresOf } from './failures.js';
import { hasProject } from './wall.js';

export interface Status {
	/** What the person should know, but nothing is wrong. */
	readonly isInfo?: boolean;
	/** For the row, where there is only space for a few words. */
	readonly short: string;
	/** For its page. It can have the words of an extension in it, so it is text and never Markdown. */
	readonly message: string;
}

/** The part of VS Code's own type that says which one it is, and whether it is installed. */
interface Extension {
	readonly identifier: { readonly id: string };
	readonly local?: { readonly manifest: { readonly version: string } };
	readonly enablementState?: EnablementState;
}

export { onDidChangeFailures as onDidChangeStatuses } from './failures.js';

/** So that Markdown shows a text as it is. VS Code's own way for that still makes a link of an address. */
export const inMarkdown = (text: string): string => text.replace(/\s+/g, ' ').replace(/[!-/:-@[-`{-~]/g, '\\$&');

const waitsForProject = (): Status => ({
	isInfo: true,
	short: localize('runs with a project, short', "Needs an environment"),
	message: localize('runs with a project', "Runs only in the window of an environment."),
});

/** The most important one is first. */
export function statusesOf(extension: Extension): Status[] {
	// Also the search for a bad extension puts them into this state, and it does that in a project, too.
	if (extension.local && extension.enablementState === EnablementState.DisabledByEnvironment && !hasProject()) {
		return [waitsForProject()];
	}
	return extension.local ? failuresOf(extension.identifier.id, extension.local.manifest.version) : [];
}

/** Writes the first status into the line of a row that has the description otherwise. */
export function showInRow(line: HTMLElement, extension: Extension, description: string): void {
	const [status] = statusesOf(extension);
	if (!status) {
		line.textContent = description;
		return;
	}
	const icon = renderIcon(status.isInfo ? Codicon.info : Codicon.warning);
	icon.style.cssText = `color: var(--vscode-problems${status.isInfo ? 'Info' : 'Warning'}Icon-foreground); font-size: inherit; vertical-align: text-bottom; margin-right: 4px;`;
	reset(line, icon);
	append(line, $('span', undefined, status.short));
}
