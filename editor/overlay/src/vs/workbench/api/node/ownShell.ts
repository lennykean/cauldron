import { accessSync, constants } from 'fs';

function canRun(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/**
 * The shell of the container, as the terminal chooses it: see ANY_SHELL. The page only knows it by the name of a profile,
 * `profile:here`. An extension starts it itself, and wants a path. Small images have it anywhere in PATH.
 */
export function ownShell(): string {
	const folders = (process.env['PATH'] ?? '').split(':').filter(folder => folder.startsWith('/'));
	return ['/bin/bash', '/bin/sh', ...folders.map(folder => `${folder}/sh`)].find(canRun) ?? '/bin/sh';
}

/** On a computer, the login sets this, and programs rely on it. Most images do not. */
export function setShell(): void {
	process.env['SHELL'] ||= ownShell();
}
