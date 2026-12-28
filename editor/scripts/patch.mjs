// Applies the patches and adds the files of overlay/ to VS Code's source.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { root, vscodeDir, vscodeVersion, workDir } from './paths.mjs';
import { run } from './tools.mjs';

const patchDir = path.join(root, 'patches');
const overlay = path.join(root, 'overlay');
/** VS Code's desktop extension host is built with it. */
const host = path.join(root, '../node/host');
const packs = path.join(root, '../extension/extension-packs/src');
/** The page reads archives with the same code as the host. */
const reader = 'src/vs/code/browser/installedExtensions/pack.ts';
const patches = fs.readdirSync(patchDir).filter(f => f.endsWith('.patch')).sort();
const files = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name)).sort();

/** What works with the paths and programs of containers: see overlay/src/vs/base/common/containerPlatform.ts. */
const containerFiles = `
	base/common/extpath.ts base/common/fuzzyScorer.ts base/common/glob.ts base/common/resources.ts base/common/uri.ts
	platform/files/common/watcher.ts platform/terminal/common/environmentVariableCollection.ts platform/workspaces/common/workspaces.ts
	workbench/api/browser/mainThreadTerminalService.ts workbench/api/common/extHostSCM.ts workbench/api/common/extHostTask.ts workbench/api/common/extHostTerminalService.ts
	workbench/common/configuration.ts
	workbench/contrib/debug/browser/loadedScriptsView.ts workbench/contrib/debug/common/debugUtils.ts
	workbench/contrib/files/browser/fileActions.ts workbench/contrib/files/browser/files.contribution.ts
	workbench/contrib/output/common/outputLinkComputer.ts
	workbench/contrib/tasks/browser/abstractTaskService.ts workbench/contrib/tasks/browser/terminalTaskSystem.ts
	workbench/contrib/tasks/common/problemCollectors.ts workbench/contrib/tasks/common/problemMatcher.ts
	workbench/contrib/terminal/browser/terminalProcessManager.ts workbench/contrib/terminal/browser/terminalProfileResolverService.ts
	workbench/contrib/terminal/browser/terminalProfileService.ts workbench/contrib/terminal/common/terminalEnvironment.ts
	workbench/contrib/terminalContrib/links/browser/terminalLinkOpeners.ts workbench/contrib/terminalContrib/links/browser/terminalLinkResolver.ts
	workbench/contrib/terminalContrib/links/browser/terminalLocalLinkDetector.ts workbench/contrib/terminalContrib/suggest/browser/terminalCompletionModel.ts
	workbench/contrib/webview/browser/resourceLoading.ts
	workbench/services/configurationResolver/common/configurationResolverExpression.ts workbench/services/configurationResolver/common/variableResolver.ts
	workbench/services/dialogs/browser/simpleFileDialog.ts workbench/services/label/common/labelService.ts workbench/services/path/common/pathService.ts
	workbench/services/search/common/search.ts workbench/services/textresourceProperties/common/textResourcePropertiesService.ts
`.trim().split(/\s+/).map(f => `src/vs/${f}`);

/** Of everything that this folder changes. With the same hash, a build has the same result. */
export function hashOfChanges() {
	const hash = createHash('sha256').update(vscodeVersion);
	for (const f of [import.meta.filename, ...patches.map(p => path.join(patchDir, p)), ...files(overlay), ...files(host), ...files(packs)]) hash.update(path.relative(root, f)).update(fs.readFileSync(f));
	return hash.digest('hex').slice(0, 16);
}

/** Does nothing if the source is in that state already. */
export async function patchSource() {
	const state = { hash: hashOfChanges(), touched: [...containerFiles], added: [reader, ...files(overlay).map(f => path.relative(overlay, f))] };
	const stamp = path.join(workDir, 'patched.json');
	const before = fs.existsSync(stamp) ? JSON.parse(fs.readFileSync(stamp, 'utf8')) : undefined;
	if (before?.hash === state.hash) return;

	// Start from the original files each time, so that a changed or removed patch leaves nothing behind.
	for (const p of patches) {
		for (const [, from, to] of fs.readFileSync(path.join(patchDir, p), 'utf8').matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) {
			state.touched.push(from);
			if (to !== from) state.added.push(to);
		}
	}
	fs.rmSync(stamp, { force: true });
	for (const f of [...before?.added ?? [], ...state.added]) fs.rmSync(path.join(vscodeDir, f), { force: true });
	const originals = [...new Set([...state.touched, ...before?.touched ?? []])];
	await run('tar', ['-xzf', `vscode-${vscodeVersion}.tar.gz`, ...originals.map(f => `vscode-${vscodeVersion}/${f}`)], { cwd: workDir });
	for (const p of patches) {
		await run('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', path.join(patchDir, p)], { cwd: vscodeDir });
		console.log(`Applied ${p}`);
	}
	fs.cpSync(overlay, vscodeDir, { recursive: true });
	fs.copyFileSync(path.join(packs, 'pack.ts'), path.join(vscodeDir, reader));
	for (const f of containerFiles) {
		const file = path.join(vscodeDir, f), old = fs.readFileSync(file, 'utf8');
		const now = old.replace(/^(import .* from '(?:\.\/|(?:\.\.\/)+base\/common\/))platform\.js';$/m, "$1containerPlatform.js';");
		if (now === old) throw new Error(`${f} does not ask for the platform any more`);
		fs.writeFileSync(file, now);
	}

	// The policies of two pages contain a hash that VS Code changes together with the page's script. Doing this
	// here keeps it out of the patches, which would otherwise break with every such change.
	const edit = (file, change) => {
		const page = path.join(vscodeDir, 'src/vs/workbench', file), old = fs.readFileSync(page, 'utf8'), now = change(old);
		if (now === old) throw new Error(`No policy found in ${file}`);
		fs.writeFileSync(page, now);
	};
	edit('services/extensions/worker/webWorkerExtensionHostIframe.html', html => html.replace(/'sha256-[^']+'/, `'sha256-${createHash('sha256').update(/<script>([^]*?)<\/script>/.exec(html)[1]).digest('base64')}'`));
	edit('contrib/webview/browser/pre/sandboxed.html', html => html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, ''));

	fs.writeFileSync(stamp, JSON.stringify(state, null, '\t'));
}
