// Whether somebody types at this moment, so that nothing that opens by itself gets their next letters.
//
// What people start ends the typing: a click, a key outside of a text, a choice in a list at the top, F5, a command of an
// extension. If they type again before a slow command shows its view, the view comes too late for the keyboard.

import { CommandsRegistry } from '../../../platform/commands/common/commands.js';

/** So long after the last key, nobody types any more. In milliseconds. */
const PAUSE = 10_000;
/** The same while a command still runs that somebody has started before they typed. */
const LONG_PAUSE = 5 * 60_000;

/** After that, whoever types has seen what is new. */
const MOMENT = 1000;

const TEXTS = 'input, textarea, .native-edit-context, [contenteditable="true"]';
/** One of them alone does nothing. */
const HELD = /^(Shift|Control|Alt|AltGraph|Meta|CapsLock|Fn|NumLock)$/;
/** `Dead` and `Process` are parts of a letter, such as an accent or a word in Japanese. */
const WRITES = /^(Enter|Backspace|Delete|Tab|Dead|Process|Unidentified)$/;

let typed = -Infinity;
/** Where that was. */
let place: Element | undefined;
/** Whether the last thing that somebody has done was a key that writes. */
let hasWritten = false;
/** Whether somebody has pressed or clicked anything since the window opened. */
let hasActed = false;
/** When the commands have begun that still run. */
const running = new Set<{ readonly began: number }>();

function stop(): void {
	typed = -Infinity;
	place = undefined;
	hasWritten = false;
}

function follow(event: KeyboardEvent): void {
	const { key, target } = event;
	if (HELD.test(key)) {
		return;
	}
	hasActed = true;
	const text = target instanceof Element && target.matches(TEXTS) ? target : undefined;
	// Whoever ends a field of one line waits for what comes of it. The terminal and the files are not `input`s.
	const isChoice = key === 'Enter' && !!text && (text.matches('input') || !!text.closest('.quick-input-widget'));
	if (!text || isChoice || /^F\d+$/.test(key)) {
		return stop();
	}
	const isShortcut = event.metaKey || (event.ctrlKey && !event.getModifierState('AltGraph'));
	hasWritten = !isShortcut && (key.length === 1 || WRITES.test(key));
	if (hasWritten) {
		typed = performance.now();
		place = text;
	}
}

// Before VS Code, which runs a command for some keys and keeps them for itself.
window.addEventListener('keydown', follow, true);
window.addEventListener('pointerdown', () => { hasActed = true; stop(); }, true);

/** Whether that is in this part of the window. */
export const typesIn = (part: 'editor' | 'panel'): boolean => !!place?.closest(`.part.${part}`);

/** A command of an installed extension has begun. */
export function followCommand(end: unknown): void {
	if (!hasWritten) {
		stop();
	}
	// An extension can also have a command for a key that writes, as those for Vim do. Then it can show what it wants until
	// that ends, and after that, the person still types.
	const command = { began: performance.now() };
	running.add(command);
	void Promise.resolve(end).catch(() => { }).finally(() => running.delete(command));
}

export function isTyping(): boolean {
	if (!place?.isConnected || [...running].some(({ began }) => began >= typed)) {
		return false;
	}
	return performance.now() - typed < (running.size ? LONG_PAUSE : PAUSE);
}

/** Resolves as soon as somebody who types right now has stopped for a moment. */
export async function pauseInTyping(): Promise<void> {
	for (let left; hasWritten && (left = typed + MOMENT - performance.now()) > 0;) {
		await new Promise(resolve => setTimeout(resolve, left));
	}
}

/**
 * Whether a person has put the keyboard somewhere. If not, a view of ours that opens by itself gets it, so that whoever
 * has just opened the page can type at once. An empty part of the editor and the page itself are nowhere.
 */
CommandsRegistry.registerCommand('_editor.hasKeyboardPlace', () => {
	const { activeElement } = document;
	return hasActed && !!activeElement && activeElement !== document.body && !activeElement.matches('.editor-group-container');
});
