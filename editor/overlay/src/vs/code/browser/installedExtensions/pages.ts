// Pages that installed extensions and their programs open in a tab of the browser. A new tab is in front at once, and what
// is in it has the logins of the person, so an address alone can do something there. VS Code asks before it opens a website
// that it does not know, but none of `localhost`: on a computer, that is the person's own. Here, all projects are there,
// and Cauldron itself.
//
// Without a question, a page of this project opens after a click, one for each. Everything else asks in a notice, which
// takes no keys away from anybody, and there is one at a time.
//
// Somebody who starts a program with F5 has clicked for its page, however long the server needs: see `Run`.

import { Disposable } from '../../../base/common/lifecycle.js';
import { URI, UriComponents } from '../../../base/common/uri.js';
import { localize } from '../../../nls.js';
import { IInstantiationService } from '../../../platform/instantiation/common/instantiation.js';
import { INotificationService, Severity } from '../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../platform/opener/common/opener.js';

/** `cauldron` is a page of Cauldron, `project` a port of the container of this window, and `other` everything else. */
export type Owner = 'cauldron' | 'project' | 'other';
let ownerOf = async (_address: string): Promise<Owner> => 'other';
export const setOwnerOfPages = (find: (address: string) => Promise<Owner>): void => void (ownerOf = find);

/** The browser itself counts a key as a click for so long, in milliseconds. */
const TYPING = 5000;
/** One program can open pages at once and without an end. */
const BETWEEN = 10_000;
/** After somebody has said no. */
const REST = 60_000;

/** What a person has started themselves, and nobody for them. Only chromeExtension/open-page.ts knows that. */
export interface Run {
	/** It has one page. The next one asks, as all others do. */
	hasOpened: boolean;
	/** Shows a page inside of Cauldron, and takes no keys away from anybody. */
	show(address: string): Promise<void>;
}

const LOCAL = /(^|\.)localhost\.?$|^127\.|^0\.0\.0\.0$|^\[::1?\]$|^\[::ffff:7f/;

/** The address of a page, as the browser understands it. */
export function pageIn(target: unknown): string | undefined {
	const text = typeof target === 'string' ? target : target && typeof (target as UriComponents).scheme === 'string' ? URI.revive(target as UriComponents).toString() : '';
	const url = /^\s*https?:/i.test(text) ? URL.parse(text) : null;
	return url?.host ? url.href : undefined;
}

/** The page that a link in a view opens, also if a command does that. A script in the view can click it. */
export function pageBehind(link: URI): string | undefined {
	if (link.scheme !== 'command') {
		return pageIn(link);
	}
	try {
		return /^(vscode\.|_workbench\.)open$/.test(link.path) ? pageIn([JSON.parse(decodeURIComponent(link.query))].flat()[0]) : undefined;
	} catch {
		return undefined;
	}
}

export class Pages extends Disposable {

	private lastTyped = -Infinity;
	private lastOpened = -Infinity;
	/** A no to a page of somebody else says nothing about those of the project. */
	private readonly lastRefused = { project: -Infinity, other: -Infinity };
	private isAsking = false;

	constructor(
		@IOpenerService private readonly openerService: IOpenerService,
		@INotificationService private readonly notificationService: INotificationService,
	) {
		super();
		// Before VS Code, which keeps some keys for itself.
		window.addEventListener('keydown', event => this.follow(event), true);
		window.addEventListener('pointerdown', () => this.lastTyped = -Infinity, true);
	}

	private follow({ key, ctrlKey, metaKey, target }: KeyboardEvent): void {
		const isLine = key === 'Enter' && target instanceof Element && !!target.closest('.editor-instance');
		if (isLine || key === 'Backspace' || (key.length === 1 && !ctrlKey && !metaKey)) {
			this.lastTyped = performance.now();
		} else if (key === 'Enter') {
			// Somebody has written a command, and wants what comes now.
			this.lastTyped = -Infinity;
		}
	}

	/**
	 * `isLink` says that it is a link in a view, where people see what they click at. A program of the project can have a
	 * `run`, and an installed extension never does. Returns whether it is open.
	 */
	async open(address: string, { isLink = false, isProgram = false, run }: { isLink?: boolean; isProgram?: boolean; run?: Run } = {}): Promise<boolean> {
		// Links in a view only come here after a real click. The window does not hear of that one itself.
		const isClicked = navigator.userActivation.isActive && (isLink || performance.now() - this.lastTyped > TYPING);
		const owner = await ownerOf(address);
		if (owner === 'cauldron') {
			return false;
		}
		const isResting = performance.now() - this.lastRefused[owner] < REST;
		if (run && !run.hasOpened && owner === 'project' && !isResting) {
			// It is no tab of the browser, so it does not wait for one. If the click has only just been, this was its page.
			run.hasOpened = true;
			if (isClicked) {
				this.lastOpened = performance.now();
			}
			await run.show(address);
			return true;
		}
		const isFresh = isClicked && navigator.userActivation.isActive;
		if (isResting && !isFresh) {
			return false;
		}
		const isKnown = owner === 'project' || (isLink && !LOCAL.test(new URL(address).hostname));
		const isTooSoon = !isLink && performance.now() - this.lastOpened < BETWEEN;
		if (!isKnown || !isFresh || isResting || isTooSoon) {
			if (this.isAsking) {
				return false;
			}
			if (!await this.ask(address, owner, isProgram ? localize('a program', "A program") : localize('an extension', "An extension"))) {
				this.lastRefused[owner] = performance.now();
				return false;
			}
			this.lastRefused[owner] = -Infinity;
		}
		this.lastOpened = performance.now();
		// VS Code would ask a second time. As a text, the address stays the one that somebody has just read.
		return this.openerService.open(address, { openExternal: true, allowTunneling: true, skipValidation: true });
	}

	private ask(address: string, owner: Owner, who: string): Promise<boolean> {
		this.isAsking = true;
		return new Promise<boolean>(done => {
			const { host } = new URL(address);
			const isElsewhere = owner === 'other' && LOCAL.test(new URL(address).hostname);
			// VS Code makes links of [text](address) in a notice.
			const shown = (address.length > 300 ? `${address.slice(0, 300)}…` : address).replaceAll('[', '%5B');
			const message = isElsewhere ? localize('open a page elsewhere', "{0} wants to open {1}, outside of this environment: {2}", who, host, shown)
				: localize('open a page', "{0} wants to open {1}: {2}", who, host, shown);
			const notice = this.notificationService.prompt(Severity.Info, message, [{ label: localize('open the page', "Open Page"), run: () => done(true) }], { sticky: true });
			this._register(notice.onDidClose(() => done(false)));
		}).finally(() => this.isAsking = false);
	}
}

let pages: Pages | undefined;
/** One for the window, also if there are several hosts. */
export const pagesOf = (services: IInstantiationService): Pages => pages ??= services.createInstance(Pages);
