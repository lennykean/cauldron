import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { bridgeInstaller } from '../web/bridge-installer.ts';

const installers = {
  macos: 'cauldron-bridge-macos.pkg',
  'windows-x64': 'cauldron-bridge-windows-x64.exe',
  'linux-x64': 'cauldron-bridge-linux-x64.tar.gz',
  'linux-arm64': 'cauldron-bridge-linux-arm64.tar.gz',
};
const targets = Object.keys(installers);
const file = new Uint8Array([0, 1, 2, 255]);
const entry = { bytes: file.length, sha256: createHash('sha256').update(file).digest('hex') };
const manifest = { version: 1, files: Object.fromEntries(targets.map(target => [target, entry])) };

// Only the browser, network and clock are stand-ins. The editor checks the bytes with Web Crypto.
function editor(t, href = 'https://example.test/cauldron/?project=example#view') {
  const requests = [];
  const downloads = [];
  const host = {
    requests, downloads, navigator: { platform: 'MacIntel', userActivation: { isActive: false } },
    manifest: () => Response.json(manifest),
    installer: () => new Response(file),
  };
  const document = {
    location: { href },
    createElement(tag) {
      assert.equal(tag, 'a');
      return { click() { downloads.push({ name: this.download, url: this.href }); } };
    },
  };
  for (const [name, value] of Object.entries({ top: { document }, navigator: host.navigator })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : Reflect.deleteProperty(globalThis, name));
  }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url: String(url), options });
    return String(url).endsWith('installers.json') ? host.manifest() : host.installer();
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => {});
  return host;
}

test('checking availability only reads the manifest beside the outer editor', async t => {
  const host = editor(t);
  assert.deepEqual(await bridgeInstaller(), { targets, preferred: 'macos' });
  assert.deepEqual(host.requests.map(r => r.url), ['https://example.test/cauldron/bridge/installers.json']);
  assert.deepEqual(host.downloads, []);
});

test('host hints take precedence over a reduced platform and are optional', async t => {
  const { navigator } = editor(t);
  for (const [platform, hints, expected] of [
    ['MacIntel', { platform: 'Windows', architecture: 'x86', bitness: '64' }, 'windows-x64'],
    ['Linux x86_64', { platform: 'Linux', architecture: 'arm', bitness: '64' }, 'linux-arm64'],
    ['Linux x86_64', { platform: 'Linux', architecture: 'x86', bitness: '32' }, undefined],
    ['Linux x86_64', { platform: 'Linux', architecture: 'riscv', bitness: '64' }, undefined],
    ['Linux aarch64', { platform: 'Android' }, undefined],
    ['Win32', undefined, 'windows-x64'],
    ['Linux x86_64', undefined, 'linux-x64'],
    ['Linux aarch64', undefined, 'linux-arm64'],
    ['Other', undefined, undefined],
  ]) {
    navigator.platform = platform;
    navigator.userAgentData = hints && { platform: hints.platform, getHighEntropyValues: async () => hints };
    const result = await bridgeInstaller();
    assert.deepEqual(result.targets, targets);
    assert.equal(result.preferred, expected, JSON.stringify([platform, hints]));
  }
  navigator.platform = 'Linux arm64';
  navigator.userAgentData = { platform: 'Linux', getHighEntropyValues: async () => { throw new Error('Unavailable'); } };
  assert.equal((await bridgeInstaller()).preferred, 'linux-arm64');
});

test('a download needs a fixed target and current browser activation', async t => {
  const host = editor(t);
  assert.equal((await bridgeInstaller('macos')).result, 'failed');
  host.navigator.userActivation.isActive = true;
  for (const invalid of [null, true, 'constructor', '__proto__', '../file', 'https://example.test/', ['macos'], { download: 'macos' }]) {
    assert.equal((await bridgeInstaller(invalid)).result, 'failed');
  }
  assert.deepEqual(host.requests, []);
  assert.deepEqual(host.downloads, []);
});

test('manual selection works without architecture hints or Uint8Array.toHex', async t => {
  const host = editor(t);
  host.navigator.userActivation.isActive = true;
  host.navigator.platform = 'Linux x86_64';
  host.navigator.userAgentData = { platform: 'Linux', getHighEntropyValues() { throw new Error('Unavailable'); } };
  const method = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toHex');
  if (method) {
    Reflect.deleteProperty(Uint8Array.prototype, 'toHex');
    t.after(() => Object.defineProperty(Uint8Array.prototype, 'toHex', method));
  }
  assert.equal((await bridgeInstaller('linux-arm64')).result, 'downloaded');
  assert.equal(host.downloads[0].name, installers['linux-arm64']);
  t.mock.timers.tick(60_000);
});

for (const [href, base] of [
  ['https://example.test/', 'https://example.test/bridge/'],
  ['https://example.test/project/index.html?project=example#view', 'https://example.test/project/bridge/'],
  ['chrome-extension://abcd/editor.html?project=example', 'chrome-extension://abcd/bridge/'],
]) {
  test('only verified bytes go to the browser from ' + base, async t => {
    const host = editor(t, href);
    host.navigator.userActivation.isActive = true;
    for (const [target, name] of Object.entries(installers)) {
      assert.equal((await bridgeInstaller(target)).result, 'downloaded');
      assert.deepEqual(host.requests.splice(0).map(({ url, options }) => {
        assert.equal(options.redirect, 'error');
        assert.equal(options.credentials, 'omit');
        assert.equal(options.cache, 'no-store');
        assert.equal(options.mode, 'same-origin');
        return url;
      }), [base + 'installers.json', base + name]);
      assert.equal(host.downloads.length, 1);
      const download = host.downloads.shift();
      assert.equal(download.name, name);
      assert.deepEqual(new Uint8Array(await resolveObjectURL(download.url).arrayBuffer()), file);
      t.mock.timers.tick(60_000);
      assert.equal(resolveObjectURL(download.url), undefined);
    }
  });
}

test('missing, oversized or malformed releases offer no downloads', async t => {
  const host = editor(t);
  host.navigator.userActivation.isActive = true;
  const withEntry = replacement => ({ version: 1, files: { ...manifest.files, macos: replacement } });
  for (const value of [
    null, {}, { ...manifest, version: 2 }, { version: 1, files: { macos: entry } },
    withEntry({ ...entry, bytes: 0 }), withEntry({ ...entry, bytes: 1.5 }),
    withEntry({ ...entry, bytes: 32 * 1024 * 1024 + 1 }), withEntry({ ...entry, sha256: 'z'.repeat(64) }),
    withEntry({ ...entry, url: 'https://example.test/file' }),
    { ...manifest, files: { ...manifest.files, extra: entry } },
  ]) {
    host.manifest = () => Response.json(value);
    assert.deepEqual((await bridgeInstaller()).targets, []);
    assert.equal((await bridgeInstaller('macos')).result, 'failed');
  }
  for (const response of [
    () => new Response(null, { status: 404 }),
    () => new Response('<html>fallback</html>'),
    () => new Response(' '.repeat(16 * 1024) + JSON.stringify(manifest)),
    () => { throw new TypeError('Offline'); },
  ]) {
    host.manifest = response;
    assert.deepEqual((await bridgeInstaller()).targets, []);
    assert.equal((await bridgeInstaller('macos')).result, 'failed');
  }
  assert.ok(host.requests.every(r => r.url.endsWith('installers.json')));
  assert.deepEqual(host.downloads, []);
});

test('recheck the manifest on click and reject missing, short, extra or changed bytes', async t => {
  const host = editor(t);
  assert.deepEqual((await bridgeInstaller()).targets, targets);
  host.navigator.userActivation.isActive = true;
  host.manifest = () => new Response(null, { status: 404 });
  assert.equal((await bridgeInstaller('macos')).result, 'failed');
  assert.equal(host.requests.length, 2);
  host.manifest = () => Response.json(manifest);
  for (const response of [
    () => new Response(file, { status: 206 }),
    () => new Response(null, { status: 404 }),
    () => new Response(file.subarray(1)),
    () => new Response(new Uint8Array([...file, 0])),
    () => new Response(new Uint8Array(file.length)),
    () => { throw new TypeError('Offline'); },
  ]) {
    host.installer = response;
    assert.equal((await bridgeInstaller('macos')).result, 'failed');
  }
  assert.deepEqual(host.downloads, []);
});
