// While the extensions start again, an open webview keeps showing what the old host wrote,
// although nobody hears clicks or keys in it. Block clicks and keys at once, dim it after a
// short pause so quick restarts do not flicker, and give it back once the new content is on
// screen (or after a limit so a view that nobody brings back does not stay dimmed for ever).

import './stale-webviews.css';
import { isHTMLElement } from '../../../base/browser/dom.js';
import { isBehind, keepFocus } from './focus.js';

/** Wait before dimming, so a restart under 300 ms does not flicker. */
const DIM_DELAY = 300;
/** Give up on views that no extension brings back, so their text stays readable. */
const GIVE_UP = 15_000;

interface Entry {
	container?: HTMLElement;
	focus?: () => void;
	stale: boolean;
	dimmed: boolean;
	/** Whether the view had the keyboard when it became stale, and nobody went elsewhere since. */
	hadFocus: boolean;
	stopWatchingFocus?: () => void;
	/** Content id sent after disconnect; cleared once the frame swaps it onto screen. */
	waitingFor?: number;
	dimTimer?: ReturnType<typeof setTimeout>;
	giveUpTimer?: ReturnType<typeof setTimeout>;
}

const entries = new WeakMap<object, Entry>();

function entryOf(webview: object): Entry {
	let entry = entries.get(webview);
	if (!entry) {
		entry = { stale: false, dimmed: false, hadFocus: false };
		entries.set(webview, entry);
	}
	return entry;
}

function watchFocusAway(entry: Entry, container: HTMLElement): void {
	entry.stopWatchingFocus?.();
	const doc = container.ownerDocument;
	const onFocusIn = (event: FocusEvent) => {
		const target = event.target;
		if (!isHTMLElement(target) || target === doc.body || target === doc.documentElement || container.contains(target)) {
			return;
		}
		entry.hadFocus = false;
		entry.stopWatchingFocus?.();
	};
	doc.addEventListener('focusin', onFocusIn, true);
	entry.stopWatchingFocus = () => {
		doc.removeEventListener('focusin', onFocusIn, true);
		entry.stopWatchingFocus = undefined;
	};
}

function shouldRestoreFocus(container: HTMLElement): boolean {
	const doc = container.ownerDocument;
	const win = doc.defaultView;
	if (!win || !doc.hasFocus() || !container.isConnected || isBehind(container)) {
		return false;
	}
	const active = doc.activeElement;
	if (active && active !== doc.body && active !== doc.documentElement && !container.contains(active)) {
		return false;
	}
	const style = win.getComputedStyle(container);
	if (style.visibility === 'hidden' || style.display === 'none') {
		return false;
	}
	const rect = container.getBoundingClientRect();
	return rect.width > 0 && rect.height > 0;
}

function applyStale(entry: Entry): void {
	const { container } = entry;
	if (!container) {
		return;
	}
	const doc = container.ownerDocument;
	const active = doc.activeElement;
	const focusedNow = doc.hasFocus() && isHTMLElement(active) && container.contains(active);
	if (focusedNow) {
		// Keep a previous true across back-to-back restarts while the container is already inert.
		entry.hadFocus = true;
	}
	keepFocus(container, () => {
		if (isHTMLElement(active) && container.contains(active)) {
			active.blur();
		}
		container.inert = true;
	});
	if (entry.hadFocus && !entry.stopWatchingFocus) {
		watchFocusAway(entry, container);
	}
	container.classList.add('cauldron-webview-stale');
	container.classList.toggle('cauldron-webview-dimmed', entry.dimmed);
}

/** Associates an overlay webview with the DOM element that holds its frame. */
export function trackWebview(webview: object, container: HTMLElement, focus?: () => void): void {
	const entry = entryOf(webview);
	entry.container = container;
	entry.focus = focus;
	if (entry.stale) {
		applyStale(entry);
	}
}

/** Called when the extension host that owned `webview` stops. */
export function markWebviewStale(webview: object): void {
	const entry = entryOf(webview);
	clearTimeout(entry.giveUpTimer);
	entry.stale = true;
	entry.waitingFor = undefined;
	applyStale(entry);

	if (!entry.dimmed && !entry.dimTimer) {
		entry.dimTimer = setTimeout(() => {
			entry.dimTimer = undefined;
			if (!entry.stale) {
				return;
			}
			entry.dimmed = true;
			entry.container?.classList.add('cauldron-webview-dimmed');
		}, DIM_DELAY);
	}

	entry.giveUpTimer = setTimeout(() => clearWebviewStale(webview), GIVE_UP);
}

/** Called when the new host sets HTML. Without a mounted frame there is no old page on screen. */
export function webviewWillLoadHtml(webview: object, contentId: number | undefined): void {
	const entry = entries.get(webview);
	if (!entry?.stale) {
		return;
	}
	if (contentId === undefined) {
		clearWebviewStale(webview);
		return;
	}
	entry.waitingFor = contentId;
}

/** Called when the outer webview page swaps the loaded frame onto screen. */
export function webviewDidLoadContent(webview: object, contentId: number | undefined): void {
	const entry = entries.get(webview);
	if (!entry?.stale || entry.waitingFor === undefined) {
		return;
	}
	if (contentId === undefined || contentId >= entry.waitingFor) {
		clearWebviewStale(webview);
	}
}

/** Called when the mounted frame is torn down (release or window move). */
export function webviewElementCleared(webview: object): void {
	const entry = entries.get(webview);
	if (entry?.stale && entry.waitingFor !== undefined) {
		clearWebviewStale(webview);
	}
}

export function clearWebviewStale(webview: object, restoreFocus = true): void {
	const entry = entries.get(webview);
	if (!entry) {
		return;
	}
	clearTimeout(entry.dimTimer);
	clearTimeout(entry.giveUpTimer);
	entry.stopWatchingFocus?.();
	const hadFocus = entry.hadFocus;
	entry.dimTimer = undefined;
	entry.giveUpTimer = undefined;
	entry.stale = false;
	entry.dimmed = false;
	entry.hadFocus = false;
	entry.waitingFor = undefined;
	if (entry.container) {
		entry.container.inert = false;
		entry.container.classList.remove('cauldron-webview-stale', 'cauldron-webview-dimmed');
		if (restoreFocus && hadFocus && shouldRestoreFocus(entry.container)) {
			entry.focus?.();
		}
	}
}
