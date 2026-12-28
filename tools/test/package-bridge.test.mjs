// node --test tools/test/package-bridge.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { linux, windows, writeInstallers } from './bridge-fixtures.mjs';

const packager = join(import.meta.dirname, '../package-bridge.mjs');
const builder = join(import.meta.dirname, '../../bridge/install/build.sh');
const cli = (...args) => spawnSync(process.execPath, [packager, ...args], { encoding: 'utf8' });
const targets = {
  macos: 'cauldron-bridge-macos.pkg',
  'windows-x64': 'cauldron-bridge-windows-x64.exe',
  'linux-x64': 'cauldron-bridge-linux-x64.tar.gz',
  'linux-arm64': 'cauldron-bridge-linux-arm64.tar.gz',
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cauldron bridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'raw');
  await writeInstallers(source);
  const output = join(dir, 'release');
  return { dir, source, output };
}

test('stage all four installers byte for byte and verify the portable release', async t => {
  const { dir, source, output } = await fixture(t);
  const result = cli(source, output);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual((await readdir(output)).sort(), [...Object.values(targets), 'installers.json'].sort());
  const files = {};
  for (const [target, name] of Object.entries(targets)) {
    const data = await readFile(join(source, name));
    assert.deepEqual(await readFile(join(output, name)), data);
    files[target] = { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
  }
  const expected = { version: 1, files };
  const manifest = join(output, 'installers.json');
  assert.deepEqual(JSON.parse(await readFile(manifest)), expected);
  const check = cli('--verify', output);
  assert.equal(check.status, 0, check.stderr);

  const { packageBridge, verifyBridge } = await import('../package-bridge.mjs');
  await assert.rejects(verifyBridge(source), /installers\.json/);
  assert.deepEqual(await verifyBridge(source, { allowRaw: true }), expected);
  assert.deepEqual(await verifyBridge(output), expected);
  const copy = join(dir, 'copy');
  await mkdir(copy);
  await writeFile(manifest, JSON.stringify(expected));
  assert.deepEqual(await packageBridge(output, copy), expected);
  assert.deepEqual(await verifyBridge(copy), expected);
  assert.deepEqual(await readFile(join(copy, 'installers.json')), await readFile(manifest));
});

test('reject incomplete, extra or linked inputs without leaving a partial release', async t => {
  const { dir, source, output } = await fixture(t);
  const { packageBridge } = await import('../package-bridge.mjs');
  const mac = join(source, targets.macos);
  const extra = join(source, 'unexpected');
  const saved = join(dir, 'saved');
  await rename(mac, saved);
  await assert.rejects(packageBridge(source, output), /macos\.pkg/);
  await symlink(saved, mac);
  await assert.rejects(packageBridge(source, output), /regular file/);
  await rm(mac);
  await rename(saved, mac);
  await writeFile(extra, 'extra');
  await assert.rejects(packageBridge(source, output), /unexpected/);
  await rm(extra);
  const link = join(dir, 'link');
  await symlink(source, link, 'dir');
  await assert.rejects(packageBridge(link + '/', output), /directory/);
  await assert.rejects(readdir(output), { code: 'ENOENT' });
  assert.deepEqual((await readdir(dir)).sort(), ['link', 'raw']);
});

test('never publish inside the input or replace existing contents or links', async t => {
  const { dir, source, output } = await fixture(t);
  const { packageBridge } = await import('../package-bridge.mjs');
  const existing = join(dir, 'existing');
  await mkdir(existing);
  await symlink(existing, output, 'dir');
  await assert.rejects(packageBridge(source, output), /directory/);
  assert.deepEqual(await readdir(existing), []);
  await writeFile(join(existing, 'keep'), 'original');
  await assert.rejects(packageBridge(source, existing), /empty/);
  assert.equal(await readFile(join(existing, 'keep'), 'utf8'), 'original');
  await assert.rejects(packageBridge(source, join(source, 'nested')), /outside/);
});

test('verification checks the schema, actual sizes and digests before reusing a release', async t => {
  const { dir, source, output } = await fixture(t);
  const { packageBridge, verifyBridge } = await import('../package-bridge.mjs');
  const manifest = await packageBridge(source, output);
  const file = join(output, 'installers.json');
  for (const change of [
    m => { m.version++; },
    m => { delete m.files.macos; },
    m => { m.files.macos.bytes++; },
    m => { m.files.macos.sha256 = 'a'.repeat(64); },
    m => { m.files.macos.path = '../other.pkg'; },
    m => { m.files.extra = m.files.macos; },
  ]) {
    const wrong = structuredClone(manifest);
    change(wrong);
    await writeFile(file, JSON.stringify(wrong));
    await assert.rejects(verifyBridge(output), /installers\.json/);
    await assert.rejects(packageBridge(output, join(dir, 'copy')), /installers\.json/);
  }
  await writeFile(file, JSON.stringify(manifest));
  const mac = join(output, targets.macos);
  const bytes = await readFile(mac);
  bytes[bytes.length - 1] ^= 1;
  await writeFile(mac, bytes);
  const result = cli('--verify', output);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /installers\.json/);
  await copyFile(join(source, targets.macos), mac);
  await rename(file, join(dir, 'other'));
  await symlink(join(dir, 'other'), file);
  await assert.rejects(verifyBridge(output), /regular file/);
});

test('check installer format, target and completeness even with no manifest', async t => {
  const { source } = await fixture(t);
  const { verifyBridge } = await import('../package-bridge.mjs');
  const check = () => verifyBridge(source, { allowRaw: true });
  async function reject(target, bad) {
    const file = join(source, targets[target]);
    const good = await readFile(file);
    await writeFile(file, bad(good));
    await assert.rejects(check(), error => error.message.includes(targets[target]));
    await writeFile(file, good);
  }
  for (const name of Object.keys(targets)) {
    await reject(name, bytes => bytes.subarray(0, -5));
    await reject(name, () => Buffer.from('wrong installer'));
  }
  await reject('linux-x64', () => linux('arm64'));
  await reject('linux-arm64', () => linux('arm64', 62));
  await reject('linux-x64', () => linux('x64', 62, files => { files.pop(); }));
  await reject('linux-x64', () => linux('x64', 62, files => { files[1].content[40]++; }));
  await reject('linux-x64', () => linux('x64', 62, files => {
    delete files[1].content;
    files[1].link = 'other';
  }));
  await reject('windows-x64', () => windows(0x8664, 0x14c));
  await reject('windows-x64', bytes => bytes.subarray(0, -1));
  await reject('windows-x64', bytes => {
    bytes[bytes.length - 1] ^= 1;
    return bytes;
  });
  // NSIS can use a 32-bit installer to install the same 64-bit program.
  await writeFile(join(source, targets['windows-x64']), windows(0x14c));
  await check();
});

test('the release script runs three builders in order and cleans up on success or failure', async t => {
  const { dir, source } = await fixture(t);
  const install = join(dir, 'bridge/install');
  const temp = join(dir, 'temp');
  await mkdir(install, { recursive: true });
  await mkdir(temp);
  await mkdir(join(dir, 'tools'));
  await writeFile(join(dir, 'tools/env.sh'), 'export PROJECT_ROOT="$PWD"\n');
  await copyFile(builder, join(install, 'build.sh'));
  await copyFile(packager, join(dir, 'tools/package-bridge.mjs'));
  for (const platform of ['linux', 'macos', 'windows']) {
    await writeFile(join(install, platform + '.sh'), [
      '[ "$PWD" = "$ROOT" ] && [ "$PROJECT_ROOT" = "$ROOT" ] || exit 12',
      '[[ $1 == "$ROOT"/* ]] || exit 13',
      'echo ' + platform + ' >> "$LOG"',
      '[ "$FAIL" != ' + platform + ' ] || exit 11',
      'cp "$RAW"/cauldron-bridge-' + platform + '* "$1/"',
    ].join('\n'));
  }
  const log = join(dir, 'order');
  for (const fail of ['macos', '']) {
    await writeFile(log, '');
    const result = spawnSync('bash', [join(install, 'build.sh'), 'my release'], {
      cwd: temp, encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: temp, RAW: source, FAIL: fail, LOG: log, ROOT: dir },
    });
    assert.equal(result.status, fail ? 11 : 0, result.stderr);
    assert.deepEqual((await readdir(dir)).sort(), ['bridge', 'order', 'raw', 'temp', 'tools']);
    assert.deepEqual(await readdir(temp), fail ? [] : ['my release']);
    assert.equal(await readFile(log, 'utf8'), fail ? 'linux\nmacos\n' : 'linux\nmacos\nwindows\n');
  }
  const check = cli('--verify', join(temp, 'my release'));
  assert.equal(check.status, 0, check.stderr);
});
