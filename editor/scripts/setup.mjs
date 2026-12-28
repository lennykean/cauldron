// Downloads everything the build and the tests need into the project's cache. Nothing is installed on the PC.
//   VS Code's source, the packages and the Node version that its build uses, and Chrome for Testing.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { vscodeNode } from './node.mjs';
import { chromePath, vscodeDir, vscodeVersion, workDir } from './paths.mjs';
import { archive, reserveSource, sha256, verifyArchive } from './source.mjs';
import { pnpm, run } from './tools.mjs';

fs.mkdirSync(workDir, { recursive: true });

const stamp = path.join(workDir, 'installed.json');

// Check the inputs and the packages pnpm actually linked. A lockfile alone cannot
// tell us that a worktree removed a package or that the tool paths have changed.
function installation(node) {
	const hash = createHash('sha256').update(sha256).update(vscodeVersion).update(workDir).update(process.platform).update(process.arch);
	const add = (dir, name) => hash.update(name).update(fs.readFileSync(path.join(dir, name)));
	const program = fs.statSync(node);
	hash.update(node).update(String(program.size)).update(String(program.mtimeMs));
	for (const file of ['setup.mjs', 'tools.mjs', 'node.mjs']) add(import.meta.dirname, file);
	for (const file of ['package.json', 'bin/pnpm.mjs']) add(path.join(workDir, 'tools/node_modules/pnpm'), file);
	add(vscodeDir, '.nvmrc');
	for (const folder of ['', 'build', 'remote']) {
		const dir = path.join(vscodeDir, folder);
		for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.pnpmfile.mjs', 'node_modules/.modules.yaml']) add(dir, file);
		hash.update(JSON.stringify(fs.readdirSync(path.join(dir, 'node_modules/.pnpm')).sort()));
	}
	const extensions = fs.globSync(['extensions/*/node_modules', 'extensions/*/server/node_modules'], { cwd: vscodeDir });
	for (const folder of ['node_modules', 'build/node_modules', 'remote/node_modules', 'extensions/node_modules', ...extensions.sort()]) {
		hash.update(folder);
		const dir = path.join(vscodeDir, folder);
		for (const name of fs.readdirSync(dir).sort()) {
			if (name.startsWith('.')) continue;
			if (name.startsWith('@')) {
				for (const pkg of fs.readdirSync(path.join(dir, name)).sort()) add(dir, path.join(name, pkg, 'package.json'));
			} else add(dir, path.join(name, 'package.json'));
		}
	}
	return hash.digest('hex');
}

async function installed() {
	try {
		const before = fs.readFileSync(stamp, 'utf8');
		const { node, hash } = JSON.parse(before);
		if (installation(node) !== hash) return false;
		await verifyArchive();
		// Another setup may have started during the checks.
		return before === fs.readFileSync(stamp, 'utf8');
	} catch (error) {
		if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
		throw error;
	}
}

async function install() {
	if (await installed()) return console.log('VS Code packages already installed.');
	await reserveSource();
	if (await installed()) return console.log('VS Code packages already installed.');
	fs.rmSync(stamp, { force: true });
	if (!fs.existsSync(archive)) {
		console.log(`Downloading VS Code ${vscodeVersion}`);
		const response = await fetch(`https://codeload.github.com/microsoft/vscode/tar.gz/refs/tags/${vscodeVersion}`);
		if (!response.ok) throw new Error(`${response.status} ${response.url}`);
		await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(`${archive}.part`));
		fs.renameSync(`${archive}.part`, archive);
	}
	await verifyArchive();

	if (!fs.existsSync(path.join(vscodeDir, 'package.json'))) {
		console.log('Unpacking');
		await run('tar', ['-xzf', path.basename(archive)], { cwd: workDir });
	}
	const node = await vscodeNode();

	// The web build needs three sets of packages: the build tools, the built-in extensions and what the browser loads.
	// No install scripts run: they only build programs for the desktop version.
	const flags = ['install', '--frozen-lockfile', '--ignore-scripts', '--reporter=append-only'];
	await pnpm([...flags, '--filter', 'code-oss-dev', '--filter', './extensions', '--filter', './extensions/*', '--filter', './extensions/*/server', '--filter', '!./extensions/copilot', '--filter', '!./extensions/vscode-*'], vscodeDir);
	await pnpm([...flags, '--filter', 'code-oss-dev-build'], path.join(vscodeDir, 'build'));
	await pnpm([...flags, '--filter', 'vscode-web'], path.join(vscodeDir, 'remote'));

	fs.writeFileSync(stamp + '.new', JSON.stringify({ node, hash: installation(node) }));
	fs.renameSync(stamp + '.new', stamp);
}

await install();
await chromePath();
console.log('Ready. Next: npm run build');
