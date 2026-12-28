// What somebody has named, and the store does not have. An ID says exactly which extension is meant, so a list without it
// needs a word: otherwise it looks as if nobody had asked for it.

import { $, append } from '../../../../base/browser/dom.js';
import { distinct } from '../../../../base/common/arrays.js';
import type { CancellationToken } from '../../../../base/common/cancellation.js';
import { DisposableStore } from '../../../../base/common/lifecycle.js';
import type { IPagedModel } from '../../../../base/common/paging.js';
import Severity from '../../../../base/common/severity.js';
import { localize } from '../../../../nls.js';
import { EXTENSION_IDENTIFIER_REGEX } from '../../../../platform/extensionManagement/common/extensionManagement.js';
import { IInstantiationService, type ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { Link } from '../../../../platform/opener/browser/link.js';
import { IExtensionRecommendationsService } from '../../../services/extensionRecommendations/common/extensionRecommendations.js';
import { IExtensionsWorkbenchService, type IExtension } from '../common/extensions.js';

/** So many have a place in one line. */
const NAMED = 3;
/** Cauldron brings these itself, and nobody asks the store for them. */
export const OURS = /^(cauldron|vscode)\./i;

interface Message {
	readonly text: string;
	readonly severity: Severity;
	readonly render: (box: HTMLElement) => void;
}

export async function notInStore(accessor: ServicesAccessor, query: string, list: IPagedModel<IExtension>, disposables: DisposableStore, token: CancellationToken): Promise<Message | undefined> {
	const [extensions, recommendations, instantiation] = [accessor.get(IExtensionsWorkbenchService), accessor.get(IExtensionRecommendationsService), accessor.get(IInstantiationService)];
	// A page of the store has fewer than it says when some of them cannot be installed here.
	const shown = Array.from({ length: list.length }, (_, i) => i).filter(i => list.isResolved(i)).map(i => list.get(i)).filter((one): one is IExtension => !!one);
	const named = await namedIn(query, shown, recommendations);
	const isHere = (id: string) => [...shown, ...extensions.local].some(({ identifier }) => identifier.id.toLowerCase() === id.toLowerCase());
	const asked = distinct(named, id => id.toLowerCase()).filter(id => !OURS.test(id) && !isHere(id));
	if (!asked.length) {
		return undefined;
	}
	// The list leaves out what cannot be installed here. That is another matter.
	const found = await extensions.getExtensions(asked.map(id => ({ id })), token);
	const missing = asked.filter(id => !found.some(({ identifier }) => identifier.id.toLowerCase() === id.toLowerCase()));
	return missing.length && !token.isCancellationRequested ? messageAbout(missing, disposables, instantiation) : undefined;
}

async function namedIn(query: string, shown: readonly IExtension[], recommendations: IExtensionRecommendationsService): Promise<string[]> {
	const text = query.trim();
	if (/^@recommended(:workspace)?$/i.test(text)) {
		return (await recommendations.getWorkspaceRecommendations()).filter(one => typeof one === 'string');
	}
	const ids = text.split(/\s+/).map(word => /^@id:(.+)$/i.exec(word)?.[1] ?? '').filter(id => EXTENSION_IDENTIFIER_REGEX.test(id));
	return EXTENSION_IDENTIFIER_REGEX.test(text) && !shown.some(one => fits(one, text.toLowerCase())) ? [text] : ids;
}

/** "node.js" looks like an ID too, and "somebody.pyth" can be the beginning of one. "somebody.go-themes" is not "somebody.go". */
function fits({ identifier, displayName }: IExtension, text: string): boolean {
	const id = identifier.id.toLowerCase();
	return displayName.toLowerCase().includes(text) || id.startsWith(text) && !id.startsWith('-', text.length);
}

function messageAbout(missing: readonly string[], disposables: DisposableStore, instantiation: IInstantiationService): Message {
	const more = missing.slice(NAMED);
	const names = [...missing.slice(0, NAMED), ...(more.length ? [localize('others not in the store', "{0} more", more.length)] : [])];
	const list = new Intl.ListFormat('en').format(names);
	const text = missing.length === 1 ? localize('not in the store', "{0} is not in Open VSX.", list) : localize('several not in the store', "{0} are not in Open VSX.", list);
	return {
		text,
		severity: Severity.Info,
		render: box => {
			box.textContent = '';
			let rest = text;
			for (const [i, name] of names.entries()) {
				const at = rest.indexOf(name);
				box.append(rest.slice(0, at));
				if (i < NAMED) {
					disposables.add(instantiation.createInstance(Link, box, { label: name, href: `https://open-vsx.org/?search=${encodeURIComponent(name)}`, title: localize('look in the store', "Open open-vsx.org") }, {}));
				} else {
					append(box, $('span', { title: more.join(', ') }, name));
				}
				rest = rest.slice(at + name.length);
			}
			box.append(rest);
		},
	};
}
