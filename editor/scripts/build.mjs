// Builds the editor into dist/.
//   node scripts/build.mjs          VS Code's own minified web build. Later runs only repeat it if a patch or an added file has changed.
//   node scripts/build.mjs --force  repeats it in any case
//   node scripts/build.mjs --quick  only the workbench, in a readable form. Needs one full build first.
//
// VS Code's source and its builds are in the project's cache, so all worktrees share them. A build needs about 6 GB of memory.
// There is one for each state of the patches, because worktrees can differ.
import fs from 'node:fs';
import path from 'node:path';
import { assemble } from './assemble.mjs';
import { hashOfChanges } from './patch.mjs';
import { buildsDir, desktopExtensionsDir, root, vscodeDir, workDir } from './paths.mjs';
import { packScript, packsReady, publish, recoverPublication } from './published.mjs';
import { applyChanges, reserveSource } from './source.mjs';
import { env, run, vscodeRun } from './tools.mjs';

if (!fs.existsSync(path.join(vscodeDir, 'node_modules'))) throw new Error('Run this first: npm run setup');

const vscode = (...args) => vscodeRun(['--experimental-strip-types', '--max-old-space-size=8192', ...args], vscodeDir);

/** The builds from before, with the one that was used last in front. */
const builds = () => fs.readdirSync(buildsDir).map(name => path.join(buildsDir, name)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);

const nodeDir = path.join(root, '../node');

/** The Node that runs the extensions of the desktop. Builds nothing if nothing has changed. */
async function buildNode() {
	const age = name => fs.statSync(path.join(nodeDir, name), { throwIfNoEntry: false })?.mtimeMs ?? 0;
	if (age('node_modules/.package-lock.json') <= age('package-lock.json')) await run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: nodeDir });
	await run('npm', ['run', '-s', 'build'], { cwd: nodeDir });
}

/** VS Code's extension host for the desktop, next to the rest of its scripts. */
async function addHost(out) {
	const { buildHost } = await import('../../node/host/build.ts');
	fs.mkdirSync(path.join(out, 'vs/cauldron'), { recursive: true });
	fs.writeFileSync(path.join(out, 'vs/cauldron/extension-host.js'), await buildHost(vscodeDir, { minify: true }));
}

/** VS Code's own extensions for the desktop. Nothing here changes them, so one build is for all states of the patches. */
async function buildDesktopExtensions() {
	if (packsReady()) return;
	await vscode('node_modules/gulp/bin/gulp.js', 'compile-extensions-build');
	// The scripts of their views, such as the Markdown preview. After the other one, which empties the folder.
	await vscode('node_modules/gulp/bin/gulp.js', 'compile-extension-media-build');
	const { packBuiltIns } = await import('../../extension/extension-packs/build.ts');
	const next = desktopExtensionsDir + '.new';
	fs.rmSync(next, { recursive: true, force: true });
	packBuiltIns(vscodeDir, path.join(vscodeDir, '.build/extensions'), next);
	fs.copyFileSync(packScript, path.join(next, 'built-by.ts'));
	publish(next, desktopExtensionsDir);
}

async function buildEditor() {
	fs.mkdirSync(buildsDir, { recursive: true });
	await buildNode();
	const quick = process.argv.includes('--quick'), force = process.argv.includes('--force');
	const build = path.join(buildsDir, hashOfChanges());
	if (!quick && !force && assemble(build, { ifBuilt: true })) return;

	await reserveSource();
	recoverPublication();
	await buildDesktopExtensions();
	if (quick) {
		const [newest] = builds();
		if (!newest) throw new Error('Run this first: npm run build');
		await applyChanges();
		await vscode('build/next/index.ts', 'bundle', '--nls', '--target', 'web', '--out', 'out-quick');
		const out = path.join(vscodeDir, 'out-quick');
		await addHost(out);
		return assemble(newest, { out });
	}

	// While this one waited, another one may have built the same.
	if (!force && assemble(build, { ifBuilt: true })) return;
	await applyChanges();
	// Gulp and the extension host start separate esbuild services. On Seattle
	// their peak competes with other teams' builds. Leave earlier tools alone.
	if (process.platform === 'linux' && process.env.CAULDRON_RUNNER === 'seattle') {
		const limits = { GOMEMLIMIT: '2200MiB', GOGC: '50' };
		Object.assign(env, limits);
		Object.assign(process.env, limits);
	}
	await vscode('node_modules/gulp/bin/gulp.js', 'vscode-web-min');
	await addHost(path.join(workDir, 'vscode-web/out'));
	publish(path.join(workDir, 'vscode-web'), build, () => builds().filter(dir => dir !== build));
	assemble(build);
}

await buildEditor();
