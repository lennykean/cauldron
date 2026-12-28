// node --test tools/test/bridge-build.test.mjs (needs npm ci in extension/)
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { windows, writeInstallers } from './bridge-fixtures.mjs';

const root = join(import.meta.dirname, '../..');
const installer = 'cauldron-bridge-macos.pkg';
const read = path => readFileSync(path, 'utf8');

// Keep the real page numbering, WXT hook and ZIP writer. Stub just the compilers and their inputs.
async function builds(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'cauldron-bridge-build-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = join(cwd, 'approved files');
  await writeInstallers(source);
  const web = join(cwd, 'editor/dist/web');
  const chrome = join(cwd, 'extension/dist/chrome-mv3');
  const zip = join(web, 'cauldron-extension.zip');
  const write = (name, text = '') => {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), text);
  };
  for (const name of ['editor/web/build.ts', 'editor/scripts/files.mjs', 'extension/panel/wxt.config.ts',
    'tools/build.sh', 'tools/package-extension.ts', 'tools/package-bridge.mjs', 'tools/stage-bridge.mjs']) {
    if (existsSync(join(root, name))) cpSync(join(root, name), join(cwd, name));
  }
  write('editor/scripts/paths.mjs', `export const distDir = ${JSON.stringify(dirname(web))}, editorDir = distDir + '/editor';`);
  write('editor/page/manifest.json', '{}');
  write('editor/dist/editor/open-editor.js');
  write('core/dist/web/wci_core_web.js');
  write('extension/build.ts', 'export function buildExtensions() {}');
  write('extension/dist/chrome-mv3/manifest.json', '{}');
  write('machine/build.ts', "export function buildFiles() { return [['bridge-client.wasm','client']]; }");
  for (const name of ['kernel/build/babayaga.wasm', 'cpu/dist/emulator.wasm', 'images/dist/images.wasm']) write(name);
  write('node_modules/vite/index.js', `
    const fs = require('node:fs');
    exports.build = ({build: {outDir}}) => {
      fs.mkdirSync(outDir, {recursive: true});
      for (const page of ['index', 'everything']) fs.writeFileSync(outDir + '/' + page + '.html', '<meta name="build" content="">');
    };`);
  write('node_modules/wxt/index.js', 'exports.defineConfig = config => config;');
  mkdirSync(join(cwd, 'extension/node_modules'));
  symlinkSync(join(root, 'extension/node_modules/fflate'), join(cwd, 'extension/node_modules/fflate'), 'junction');
  const run = (args, installers, folder = cwd) => {
    const env = { PATH: process.env.PATH };
    if (installers !== undefined) env.CAULDRON_BRIDGE_INSTALLERS = installers;
    return spawnSync(process.execPath, args, { cwd: folder, env, encoding: 'utf8' });
  };
  const page = input => run(['web/build.ts'], input, join(cwd, 'editor'));
  const extension = input => run(['--input-type=module', '-e',
    `import config from './wxt.config.ts'; await config.hooks['build:done']({config:{outDir:${JSON.stringify(chrome)}}});`], input, join(cwd, 'extension/panel'));
  const pack = input => run(['tools/package-extension.ts'], input);
  write('tools/setup.ts', 'process.exit(17);');
  const preflight = installers => spawnSync('bash', ['tools/build.sh'], {
    cwd, env: { PATH: process.env.PATH, CAULDRON_BRIDGE_INSTALLERS: installers }, encoding: 'utf8',
  });
  return { web, chrome, zip, source, page, extension, pack, preflight };
}

function ok(result) {
  assert.equal(result.status, 0, result.stderr);
}

test('Bridge downloads participate in web numbering and match the unpacked extension and ZIP', async t => {
  const { web, chrome, zip, source, page, extension, pack } = await builds(t);
  ok(page());
  const dev = read(join(web, 'index.html'));
  writeFileSync(zip, 'previous ZIP');
  ok(page());
  assert.equal(read(zip), 'previous ZIP');
  ok(page(source));
  assert.notEqual(read(join(web, 'index.html')), dev);
  assert.equal(existsSync(zip), false);
  ok(extension(join(web, 'bridge')));
  ok(pack(source));
  const names = readdirSync(join(web, 'bridge')).sort();
  assert.deepEqual(names, [...readdirSync(source), 'installers.json'].sort());
  for (const name of names) {
    const bytes = readFileSync(join(web, 'bridge', name));
    assert.ok(bytes.equals(readFileSync(join(chrome, 'bridge', name))), name);
    assert.ok(bytes.equals(execFileSync('unzip', ['-p', zip, 'bridge/' + name])), name);
  }
  ok(page());
  ok(extension());
  assert.equal(read(join(web, 'index.html')), dev);
  for (const path of [zip, join(web, 'bridge'), join(chrome, 'bridge')]) assert.equal(existsSync(path), false, path);
  ok(pack());
  assert.doesNotMatch(execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }), /^bridge\//m);
});

test('The ZIP writer refuses absent, stale and unapproved Bridge files', async t => {
  const { web, chrome, zip, source, page, extension, pack } = await builds(t);
  ok(page(source));
  ok(extension());
  assert.equal(pack(source).status, 1);
  ok(extension(source));
  assert.equal(pack().status, 1);
  writeFileSync(join(chrome, 'bridge', installer), 'old');
  assert.equal(pack(source).status, 1);
  ok(extension(source));
  const exe = join(source, 'cauldron-bridge-windows-x64.exe');
  writeFileSync(exe, windows(0x14c));
  const stale = pack(source);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /Stale Bridge installers/);
  writeFileSync(exe, windows());
  rmSync(join(web, 'bridge', installer));
  assert.equal(pack(source).status, 1);
  assert.equal(existsSync(zip), false);
  rmSync(join(source, installer));
  assert.equal(page(source).status, 1);
  assert.equal(extension(source).status, 1);
  assert.equal(page('').status, 1);
});

test('A missing, linked or mismatched browser client must not disappear from a release ZIP', async t => {
  const { web, chrome, zip, source, page, extension, pack } = await builds(t);
  ok(page('approved files'));
  ok(extension(source));
  const path = 'machine/bridge-client.wasm';
  const file = join(chrome, path);
  rmSync(file);
  assert.equal(pack(source).status, 1);
  writeFileSync(file, 'old');
  assert.equal(pack(source).status, 1);
  rmSync(file);
  symlinkSync(join(web, path), file);
  assert.equal(pack(source).status, 1);
  assert.equal(existsSync(zip), false);
});

test('A partial installer set fails before tools/build.sh starts setup', async t => {
  const { source, preflight } = await builds(t);
  assert.equal(preflight('approved files').status, 17);
  rmSync(join(source, installer));
  const failed = preflight('approved files');
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /cauldron-bridge-macos\.pkg/);
});
