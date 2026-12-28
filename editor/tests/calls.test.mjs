// Each call that an extension host can make to VS Code's main side has a rule in calls.ts. A new version of VS Code can
// bring more, and somebody has to decide about them. Until then, installed extensions cannot use them.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { CALLS } from '../overlay/src/vs/code/browser/installedExtensions/calls.ts';
import { root, vscodeVersion, workDir } from '../scripts/paths.mjs';

/** With the patches of this folder. All worktrees share the source that is built, and it has those of whoever built last. */
const vscode = fs.mkdtempSync(path.join(os.tmpdir(), 'cauldron-calls-'));
after(() => fs.rmSync(vscode, { recursive: true, force: true }));
const API = 'src/vs/workbench/api/common', patches = path.join(root, 'patches');
execFileSync('tar', ['-xzf', path.join(workDir, `vscode-${vscodeVersion}.tar.gz`), '-C', vscode, '--strip-components=1', `vscode-${vscodeVersion}/${API}`]);
for (const patch of fs.readdirSync(patches).filter(name => name.endsWith('.patch')).sort()) {
	execFileSync('git', ['-c', 'core.autocrlf=false', 'apply', '--whitespace=nowarn', `--include=${API}/*`, path.join(patches, patch)], { cwd: vscode });
}

const folder = path.join(vscode, API);
const read = file => fs.readFileSync(path.join(folder, file), 'utf8');
const source = read('extHost.protocol.ts');

/** The methods of an interface, with those of the ones that it extends. These can be in another file. */
function methodsOf(name, text = source) {
	const found = new RegExp(`^export interface ${name}(?: extends ([^{]+))? \\{\\n([\\s\\S]*?)^\\}`, 'm').exec(text);
	if (!found) {
		const [, file] = new RegExp(`^import \\{[^}]*\\b${name}\\b[^}]*\\} from '(.+)\\.js';`, 'm').exec(text) ?? assert.fail(`There is no ${name}`);
		return methodsOf(name, read(`${file}.ts`));
	}
	const [, bases = '', body] = found;
	return [...body.matchAll(/^\t(\$\w+)\??[(<:]/gm)].map(([, method]) => method)
		.concat(bases.split(',').map(base => base.trim()).filter(base => base && base !== 'IDisposable').flatMap(base => methodsOf(base, text)));
}
/** Which interface is behind which name in the messages. */
const [, contexts] = /^export const MainContext = \{([\s\S]*?)^\};/m.exec(source);
const shapes = [...contexts.matchAll(/createProxyIdentifier<(\w+)>\('(\w+)'\)/g)].map(([, shape, sid]) => [sid, shape]);

test('each call has a rule', () => {
	assert.ok(shapes.length > 70);
	const missing = shapes.flatMap(([sid, shape]) => methodsOf(shape).filter(method => !Object.hasOwn(CALLS[sid] ?? {}, method)).map(method => `${sid}.${method}`));
	assert.deepEqual(missing, []);
});

test('and no rule is for a call that is gone', () => {
	const known = new Map(shapes);
	const gone = Object.entries(CALLS).flatMap(([sid, rules]) => Object.keys(rules).filter(method => !known.has(sid) || !methodsOf(known.get(sid)).includes(method)).map(method => `${sid}.${method}`));
	assert.deepEqual(gone, []);
});
