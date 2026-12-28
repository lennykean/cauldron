// Which languages installed extensions know. Cauldron has language servers of its own, and two for one file would answer
// everything twice. So ours step back for a language as soon as somebody has installed another one, and come back when it
// is gone: see extension/languages.

/** What a language server does at least. Others add something, such as one more kind of completion, and ours go on. */
const WHOLE = ['$registerDefinitionSupport', '$registerCompletionsProvider', '$registerHoverProvider'];

const all = new Map<unknown, { kind: string; languages: string[] }>();
let known = '';
let tell: ((languages: string[]) => void) | undefined;

/** For filters like `{ language: 'go', scheme: 'file' }`. One for all languages does not know any of them. */
function languagesIn(selector: unknown): string[] {
	return (Array.isArray(selector) ? selector : [selector]).flatMap(filter => {
		const language = typeof filter === 'string' ? filter : filter?.language;
		return typeof language === 'string' && language !== '*' ? [language] : [];
	});
}

export function languagesOfInstalled(): string[] {
	const kinds = new Map<string, Set<string>>();
	for (const { kind, languages } of all.values()) {
		for (const language of languages) {
			kinds.set(language, (kinds.get(language) ?? new Set()).add(kind));
		}
	}
	return [...kinds].filter(([, { size }]) => size === WHOLE.length).map(([language]) => language).sort();
}

function changed(): void {
	const now = languagesOfInstalled();
	if (String(now) !== known) {
		known = String(now);
		tell?.(now);
	}
}

/** The wall hears each call. `$unregister` has the same number as what it ends. */
export function hearsAbout(name: string, [handle, selector]: unknown[]): void {
	if (WHOLE.includes(name)) {
		all.set(handle, { kind: name, languages: languagesIn(selector) });
		changed();
	} else if (name === '$unregister' && all.delete(handle)) {
		changed();
	}
}

/** The host has ended, with all of its extensions. */
export function forgetLanguages(): void {
	all.clear();
	changed();
}

export const onLanguagesOfInstalled = (listener: (languages: string[]) => void): void => void (tell = listener);
