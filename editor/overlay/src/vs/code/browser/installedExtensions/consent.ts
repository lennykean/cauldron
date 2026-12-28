// Extensions once ran without Node and could start no programs, unless somebody chose otherwise. Whoever has turned the
// other way off has decided something, and an update of Cauldron does not change that. So their extensions wait until they
// have answered once: see question.ts. Nobody else ever hears of it.

import { Emitter } from '../../../base/common/event.js';

/** 'off' is from the setting of that time, and is gone after the answer. */
const KEY = 'cauldron.desktopExtensions';
export const waitsForAnswer = (): boolean => localStorage.getItem(KEY) === 'off';

const answered = new Emitter<void>();
export const onDidAnswer = answered.event;
/** Also for windows that have only waited for the answer in another one. */
export function hasAnswered(): void {
	localStorage.removeItem(KEY);
	answered.fire();
}
