import fs from 'node:fs';
import path from 'node:path';

/**
 * Puts all files of a folder into another one, without copying them: both names stand for the same file on the
 * disk. `change` can return a new text for a file, which then becomes a file of its own.
 */
export function linkFolder(from, to, { skip = () => false, change = () => undefined } = {}) {
	for (const entry of fs.readdirSync(from, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue;
		const source = path.join(entry.parentPath, entry.name);
		const name = path.relative(from, source).replaceAll('\\', '/');
		if (skip(name)) continue;
		const target = path.join(to, name);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		const text = change(name, source);
		if (text !== undefined) fs.writeFileSync(target, text);
		else fs.linkSync(source, target);
	}
}

/** Smaller scripts are not worth a file of their own. */
const LARGE_SCRIPT = 1 << 20;

/**
 * For `linkFolder`: a large script without characters beyond Latin, or undefined if it has none anyway. With one such
 * character, the browser keeps the whole script with two bytes for each: 27 MB more for VS Code, in every page.
 *
 * Only for what esbuild has written. It uses \u in all texts and names itself, and leaves only regular expressions as
 * they are. There, \u means the same.
 */
export function narrowScript(name, source) {
	if (!name.endsWith('.js') || fs.statSync(source).size < LARGE_SCRIPT) return undefined;
	const text = fs.readFileSync(source, 'utf8');
	const narrow = text.replace(/[^\0-\xff]/g, unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`);
	return narrow === text ? undefined : narrow;
}

export function sizeOf(folder) {
	const files = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
	const bytes = files.reduce((sum, entry) => sum + fs.statSync(path.join(entry.parentPath, entry.name)).size, 0);
	return `${files.length} files, ${(bytes / 1e6).toFixed(0)} MB`;
}
