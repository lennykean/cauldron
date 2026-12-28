// Small extensions, made for a test, as the store has them.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const place = fs.mkdtempSync(path.join(tmpdir(), 'cauldron-extensions-'));

/** VS Code asks once for each publisher, so each has its own. Without `isWhole`, the store knows it, but does not have its archive. `files` go into its folder `media`, `modules` are the code of packages that it brings along, and `texts` are for `%NAME%` in its package.json. */
export function make(name, { isWhole = true, files = {}, modules = {}, texts, ...more } = {}, code = 'exports.activate = () => {};\n') {
	const folder = path.join(place, name);
	fs.mkdirSync(path.join(folder, 'extension'), { recursive: true });
	fs.writeFileSync(path.join(folder, 'extension/main.js'), code);
	fs.writeFileSync(path.join(folder, 'extension/package.json'), JSON.stringify({ publisher: `by-${name}`, name, displayName: name, version: '1.0.0', engines: { vscode: '^1.80.0' }, main: './main.js', ...more }));
	if (texts) fs.writeFileSync(path.join(folder, 'extension/package.nls.json'), JSON.stringify(texts));
	fs.mkdirSync(path.join(folder, 'extension/media'));
	for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, 'extension/media', file), text);
	for (const [module, text] of Object.entries(modules)) {
		fs.mkdirSync(path.join(folder, 'extension/node_modules', module), { recursive: true });
		fs.writeFileSync(path.join(folder, 'extension/node_modules', module, 'index.js'), text);
	}
	if (isWhole) execFileSync('zip', ['-qr', `${folder}.vsix`, 'extension'], { cwd: folder });
	return `${folder}.vsix`;
}
