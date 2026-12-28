// What stands next to the name of a folder at the top of the explorer. The addresses are those of
// extension/container-tools/src/folders.ts.

import type { URI } from '../../../base/common/uri.js';

const WORDS: Record<string, string> = { 'cauldron-home': 'Cauldron Home', container: 'container', volume: 'volume' };

export const aboutFolder = ({ scheme }: URI): string | undefined => WORDS[scheme];

/** For a window with one folder, whose name is at the top: `in shop-dev`. */
let where: string | undefined;
export const whereFolderIs = (): string | undefined => where;
/** Before the window opens. */
export function setWhereFolderIs(text: string): void {
	where = text;
}
