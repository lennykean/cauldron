// Puts the results together:
//   dist/editor          the editor, for a page that wants to contain it: `openEditor` in open-editor.js
//   dist/test-extension  a Chrome extension with the editor and a fake container, for the tests
//
//   node scripts/assemble.mjs [a build of VS Code] [another folder for its compiled `out`]
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { linkFolder, narrowScript, sizeOf } from './files.mjs';
import { hashOfChanges } from './patch.mjs';
import { buildsDir, distDir, editorDir, root, testExtensionDir } from './paths.mjs';
import { packsReady, readPublished } from './published.mjs';

// Left out: source maps, the Agents app, and pages that only a normal web site uses.
const unwanted = [/\.map$/, /^vs\/sessions\//, /^vs\/code\/browser\/workbench\//, /^nls\.(keys|metadata|messages)\.json$/,
	/^vs\/workbench\/contrib\/webview\/browser\/pre\/(fake\.html|index\.html)$/];

// Keep partial links private. If a publication moved an input while linking,
// only the complete generation goes into dist.
export function assemble(web = path.join(buildsDir, hashOfChanges()), { out, ifBuilt = false } = {}) {
	const work = path.join(root, '../.work');
	fs.mkdirSync(work, { recursive: true });
	const temp = fs.mkdtempSync(path.join(work, 'linking-vscode-'));
	const next = path.join(temp, 'vscode');
	try {
		const linked = readPublished(web, (build, packs) => {
			if (!packsReady(packs)) return false;
			fs.rmSync(next, { recursive: true, force: true });
			const relative = out ? path.relative(web, out) : 'out';
			const source = path.isAbsolute(relative) || relative.startsWith('..') ? out : path.join(build, relative);
			linkFolder(source, path.join(next, 'out'), { skip: name => unwanted.some(pattern => pattern.test(name)), change: narrowScript });
			for (const folder of ['extensions', 'node_modules']) {
				const change = folder === 'extensions' ? narrowScript : undefined;
				linkFolder(path.join(build, folder), path.join(next, folder), { skip: name => name.endsWith('.map'), change });
			}
			linkFolder(packs, path.join(next, 'vscode-extensions'), { skip: name => name === 'built-by.ts' });
			if (ifBuilt || process.env.CAULDRON_EDITOR_FREE_GB && path.dirname(build) === buildsDir) fs.utimesSync(build, new Date(), new Date());
			return true;
		});
		if (!linked) {
			if (ifBuilt) return false;
			throw new Error(`Missing build at ${web} or mismatched desktop extensions. Run npm run build.`);
		}
		if (ifBuilt) console.log('VS Code is built already');
		fs.rmSync(distDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		fs.mkdirSync(editorDir, { recursive: true });
		fs.renameSync(next, path.join(editorDir, 'vscode'));
	} finally {
		fs.rmSync(temp, { recursive: true, force: true });
	}

	// For the extensions that people install.
	const node = path.join(root, '../node/dist');
	if (!fs.existsSync(node)) throw new Error('There is no Node for extensions. In node/: npm ci && npm run build');
	for (const name of ['node-24.js', 'node-24.LICENSE.txt']) fs.copyFileSync(path.join(node, name), path.join(editorDir, 'vscode/out/vs/cauldron', name));
	fs.copyFileSync(path.join(root, 'vscode-LICENSE.txt'), path.join(editorDir, 'vscode', 'LICENSE.txt'));
	fs.cpSync(path.join(root, 'page', 'webview'), path.join(editorDir, 'webview'), { recursive: true });
	fs.writeFileSync(path.join(editorDir, 'open-editor.js'), stripTypeScriptTypes(fs.readFileSync(path.join(root, 'page/open-editor.ts'), 'utf8')));

	const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
	fs.cpSync(path.join(root, 'tests', 'extension'), testExtensionDir, { recursive: true });
	fs.writeFileSync(path.join(testExtensionDir, 'manifest.json'), JSON.stringify({ ...read('tests/extension/manifest.json'), ...read('page/manifest.json') }, null, 2));
	linkFolder(editorDir, path.join(testExtensionDir, 'editor'));

	console.log(`${path.relative(root, editorDir)}: ${sizeOf(editorDir)}`);
	return true;
}

if (import.meta.main) assemble(process.argv[2], { out: process.argv[3] });
