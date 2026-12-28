// Which of VS Code's own extensions can run next to installed ones.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { unzipSync } from 'fflate';
import { desktopExtensionsDir } from '../../../editor/scripts/paths.mjs';
import { packBuiltIns, type Index } from '../build.ts';

function write(folder: string, files: Record<string, string | object>): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
}
const manifest = (name: string, more: object = {}) => ({ publisher: 'vscode', name, main: './dist/main.js', displayName: '%name%', ...more });

test('whoever keeps logins, or gets them without a question, is not in it, and has a name', () => {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-built-ins-'));
  const [source, built, out] = ['source', 'built', 'out'].map((name) => join(folder, name)) as [string, string, string];
  const manifests = {
    git: manifest('git', { contributes: { notebookRenderer: [{ id: 'one', entrypoint: './view/one.js' }, { id: 'two', entrypoint: { extends: 'one', path: './view/two.js' } }] } }),
    logins: manifest('logins', { contributes: { authentication: [{ id: 'github', label: 'GitHub' }] } }),
    trusted: manifest('trusted'),
    processor: manifest('processor'),
    colors: { ...manifest('colors'), main: undefined },
  };
  write(source, { 'product.json': { trustedExtensionAuthAccess: { github: ['VSCode.trusted'] }, builtInExtensions: [{ name: 'by.elsewhere' }] } });
  for (const [name, one] of Object.entries(manifests)) {
    const files = { 'package.json': one, 'package.nls.json': { name: `The ${name}` } };
    write(join(source, 'extensions', name), files);
    write(join(built, name), { ...files, 'dist/main.js': 'secret', 'dist/main.js.map': '{}', 'media/icon.svg': '<svg/>', 'media/view.js': 'view', ...(name === 'processor' && { 'fast.node': '' }) });
  }
  write(built, { 'node_modules/typescript/lib/tsserver.js': 'server' });
  packBuiltIns(source, built, out);

  const { version, extensions, missing }: Index = JSON.parse(readFileSync(join(out, 'index.json'), 'utf8'));
  assert.deepEqual(extensions.map(({ folder }) => folder), ['git']);
  assert.deepEqual(missing.map(({ id, name }) => [id, name]).sort(), [['by.elsewhere', 'by.elsewhere'], ['vscode.logins', 'The logins'], ['vscode.processor', 'The processor'], ['vscode.trusted', 'The trusted']]);
  assert.deepEqual(Object.keys(unzipSync(readFileSync(join(out, `${version}.zip`)))).sort(), ['dist/main.js', 'media/icon.svg', 'media/view.js', 'package.json', 'package.nls.json'].map((name) => `extension/extensions/git/${name}`).concat('extension/extensions/node_modules/typescript/lib/tsserver.js').sort());
  // The page only loads pictures and the like from there, and what draws in notebooks from its own web version.
  assert.deepEqual(readdirSync(join(out, version, 'extensions')), ['git']);
  assert.ok(!existsSync(join(out, version, 'extensions/git/dist/main.js')));
  assert.ok(!existsSync(join(out, version, 'extensions/git/media/view.js')));
  assert.deepEqual((extensions[0]!.manifest.contributes as { notebookRenderer: unknown }).notebookRenderer, [
    { id: 'one', entrypoint: '../../../../extensions/git/view/one.js' },
    { id: 'two', entrypoint: { extends: 'one', path: '../../../../extensions/git/view/two.js' } },
  ]);
});

test('that is so for the VS Code that we use', { skip: !existsSync(desktopExtensionsDir) }, () => {
  const { extensions, missing }: Index = JSON.parse(readFileSync(join(desktopExtensionsDir, 'index.json'), 'utf8'));
  assert.deepEqual(extensions.filter(({ manifest }) => manifest.contributes?.authentication), []);
  assert.ok(missing.some(({ id }) => id === 'vscode.github-authentication'));
  assert.ok(['git', 'git-base', 'typescript-language-features'].every((name) => extensions.some(({ folder }) => folder === name)));
});

/** The files that a manifest names for the page, wherever they stand in it. */
const scriptsIn = (part: unknown): string[] =>
  typeof part === 'string' ? (/^\.\/.*\.(js|mjs|css)$/.test(part) ? [part.slice(2)] : []) : Object.values(part ?? {}).flatMap(scriptsIn);

test('their views have the scripts and styles that the manifests name', { skip: !existsSync(desktopExtensionsDir) }, () => {
  const { version, extensions }: Index = JSON.parse(readFileSync(join(desktopExtensionsDir, 'index.json'), 'utf8'));
  const packed = new Map(Object.entries(unzipSync(readFileSync(join(desktopExtensionsDir, `${version}.zip`)))));
  const manifests = extensions.map(({ folder }) => ({ folder, manifest: JSON.parse(Buffer.from(packed.get(`extension/extensions/${folder}/package.json`)!).toString()) }));
  const named = manifests.flatMap(({ folder, manifest }) => scriptsIn(manifest.contributes).map((name) => `extensions/${folder}/${name}`));
  assert.ok(named.length > 5, String(named));
  assert.deepEqual(named.filter((name) => !packed.has(`extension/${name}`)), []);
  assert.ok(named.includes('extensions/markdown-language-features/media/index.js'));
});
