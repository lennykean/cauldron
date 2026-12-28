// node --test tools/test/pages.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { writeInstallers } from './bridge-fixtures.mjs';
import { startServer } from '../../server/serve.ts';

const packager = join(import.meta.dirname, '../pages/package.mjs');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const read = file => readFileSync(file, 'utf8');

// machine/build.ts leaves missing build inputs out of the digest table too.
function build(t, omit) {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-pages-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const web = join(folder, 'editor/dist/web');
  const output = join(folder, 'site');
  function add(name, text = name) {
    const path = join(web, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  for (const name of ['index', 'everything']) {
    add(name + '.html', `<meta name="build" content="0123456789abcdef"><meta name="cauldron-host" content="server"><script type="module" src="./assets/${name}.js"></script>`);
    add(`assets/${name}.js`, 'const proxy = "/git/";');
  }
  for (const name of ['everything-download.js', 'extensions/index.json', 'editor/open-editor.js', 'editor/webview/index.html']) add(name);
  add('editor/webview/host.js', 'element.src = contentPage.href;');
  add('editor/vscode/out/vs/code/browser/chromeExtension/workbench.js',
    'e.setAttribute("class","web-worker-ext-host-iframe"),e.setAttribute("sandbox","allow-scripts")');
  for (const name of ['disk-worker.js', 'packs-worker.js', 'packs-service.js', 'tools.json', 'tools.tar', 'terminal.json', 'terminal.tar']) {
    add('machine/' + name);
  }
  const digests = {};
  for (const name of ['babayaga.wasm', 'emulator.wasm', 'emulator-96m.wasm', 'emulator-1g.wasm', 'emulator-3g.wasm',
    'translator.wasm', 'images.wasm', 'bridge-client.wasm', 'images/worker.js', 'program-worker.js', 'files-worker.js', 'translator.js']) {
    if (name === omit) continue;
    const text = name.endsWith('.js') ? 'const proxy = "/registry/";' : name;
    add('machine/' + name, text);
    digests[name] = digest(text);
  }
  add('machine/kernel-thread.js', JSON.stringify(digests));
  return {
    folder, web, output, add,
    pack: () => spawnSync(process.execPath, [packager, output, '--web', web], { encoding: 'utf8' }),
  };
}

test('Pages rewrites worker digests in the copy and leaves the web build alone', t => {
  const { web, output, pack } = build(t);
  const result = pack();
  assert.equal(result.status, 0, result.stderr);
  for (const root of [web, output]) {
    const digests = JSON.parse(read(join(root, 'machine/kernel-thread.js')));
    for (const [name, hash] of Object.entries(digests)) assert.equal(hash, digest(read(join(root, 'machine', name))));
  }
  const worker = 'machine/images/worker.js';
  assert.equal(read(join(web, worker)), 'const proxy = "/registry/";');
  assert.equal(read(join(output, worker)), 'const proxy = "cauldron-static:/registry/";');
});

test('Pages rejects a build missing one emulator, even if omitted from the machine digest table', t => {
  const { output, pack } = build(t, 'emulator-96m.wasm');
  const result = pack();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Missing machine\/emulator-96m\.wasm/);
  assert.equal(existsSync(output), false);
});

test('Pages rejects a partial worker digest table', t => {
  const { add, output, pack } = build(t, 'images/worker.js');
  add('machine/images/worker.js');
  const result = pack();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Missing machine digest: images\/worker\.js/);
  assert.equal(existsSync(output), false);
});

for (const file of ['translator.js', 'images.wasm']) {
  test(`Pages rejects ${file} from a different build and removes the partial site`, t => {
    const { add, output, pack } = build(t);
    add('machine/' + file, 'old build');
    const result = pack();
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes('Mismatched worker: ' + file), result.stderr);
    assert.equal(existsSync(output), false);
  });
}

const mac = 'bridge/cauldron-bridge-macos.pkg';
const extension = {
  manifest_version: 3, name: 'Cauldron', version: '1.0',
  background: { service_worker: 'background.js' }, side_panel: { default_path: 'sidepanel.html' },
};
const assets = ['background.js', 'sidepanel.html', 'offscreen.html', 'editor.html', 'editor/open-editor.js', 'machine/kernel-thread.js', 'machine/babayaga.wasm'];

function zipExtension(web, files) {
  const zip = join(web, 'cauldron-extension.zip');
  rmSync(zip, { force: true });
  const folder = join(dirname(web), 'chrome-mv3');
  mkdirSync(folder, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), bytes);
  }
  const bridge = readdirSync(join(web, 'bridge')).map(name => 'bridge/' + name);
  execFileSync('zip', ['-q', zip, 'machine/bridge-client.wasm', ...bridge], { cwd: web });
  if (Object.keys(files).length) execFileSync('zip', ['-q', zip, ...Object.keys(files)], { cwd: folder });
}

const chrome = {
  'manifest.json': JSON.stringify(extension),
  ...Object.fromEntries(assets.map(name => [name, name])),
};

async function downloads(web) {
  const folder = join(web, 'bridge');
  await writeInstallers(folder);
  const files = {};
  for (const name of readdirSync(folder)) {
    const target = name.slice('cauldron-bridge-'.length).split('.')[0];
    const bytes = readFileSync(join(folder, name));
    files[target] = { bytes: bytes.length, sha256: digest(bytes) };
  }
  writeFileSync(join(folder, 'installers.json'), JSON.stringify({ version: 1, files }));
  zipExtension(web, chrome);
}

// Run the actual deployment script with a local stand-in for both GitHub calls.
async function release(t, change = () => {}) {
  const { folder, web } = build(t);
  await downloads(web);
  change(web);
  for (const name of ['pages', 'deploy-pages.sh', 'package-bridge.mjs']) {
    const file = join(import.meta.dirname, '..', name);
    if (existsSync(file)) cpSync(file, join(folder, 'tools', name), { recursive: true });
  }
  const command = `
    gh() {
      echo "$1 $2" >> calls
      if [[ "$1 $2" == 'release upload' ]]; then
        [[ "$3 $5 $6" == 'v1 --repo sample/repo' ]]
        cp "$4" cauldron-pages.tar.gz
      else
        [[ "$*" == 'workflow run pages.yml --repo sample/repo -f tag=v1' ]]
      fi
    }
    . "$0"`;
  const result = spawnSync('bash', ['-c', command, 'tools/deploy-pages.sh', 'sample/repo', 'v1'], {
    cwd: folder, encoding: 'utf8', env: { HOME: folder, PATH: process.env.PATH },
  });
  assert.deepEqual(readdirSync(join(folder, '.work')), []);
  return { folder, result };
}

test('The release script rejects an empty download before uploading the archive', async t => {
  const { folder, result } = await release(t, web => writeFileSync(join(web, 'cauldron-extension.zip'), ''));
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Empty .*cauldron-extension\.zip/);
  assert.equal(existsSync(join(folder, 'calls')), false);
});

function workflow(folder) {
  const workflow = read(join(import.meta.dirname, '../../.github/workflows/pages.yml'));
  const unpack = /- name: Unpack static files\n +run: \|\n((?:          .*\n)+)/.exec(workflow)[1].replace(/^          /gm, '');
  const run = command => spawnSync('bash', ['-ec', command], { cwd: folder, encoding: 'utf8' });
  return { unpack, run };
}

const { 'manifest.json': manifest, ...withoutManifest } = chrome;
const { 'offscreen.html': offscreen, ...withoutOffscreen } = chrome;
const invalid = {
  'Bridge files alone': {},
  'nested manifest': { ...withoutManifest, 'nested/manifest.json': manifest },
  'malformed manifest': { ...chrome, 'manifest.json': '{' },
  'Manifest V2': { ...chrome, 'manifest.json': JSON.stringify({ ...extension, manifest_version: 2 }) },
  'missing offscreen page': withoutOffscreen,
  'missing declared worker': { ...chrome, 'manifest.json': JSON.stringify({ ...extension, background: { service_worker: 'missing.js' } }) },
  'empty side panel': { ...chrome, 'sidepanel.html': '' },
  'empty machine': { ...chrome, 'machine/babayaga.wasm': '' },
};

test('The release script rejects incomplete extension ZIPs before upload', async t => {
  for (const [description, files] of Object.entries(invalid)) {
    const { folder, result } = await release(t, web => zipExtension(web, files));
    assert.equal(result.status, 1, description);
    assert.match(result.stderr, /manifest.json|extension ZIP/i);
    assert.equal(existsSync(join(folder, 'calls')), false);
  }
});

test('The Pages workflow rejects incomplete extension ZIPs on retry', async t => {
  const { folder, result } = await release(t);
  assert.equal(result.status, 0, result.stderr);
  const { unpack, run } = workflow(folder);
  const site = join(folder, 'site');
  assert.equal(run(unpack).status, 0);
  for (const [description, files] of Object.entries(invalid)) {
    zipExtension(site, files);
    const archive = run('COPYFILE_DISABLE=1 tar -czf cauldron-pages.tar.gz -C site .');
    assert.equal(archive.status, 0, archive.stderr);
    rmSync(site, { recursive: true });
    const rejected = run(unpack);
    assert.equal(rejected.status, 1, description);
    assert.match(rejected.stderr, /manifest.json|extension ZIP/i);
  }
});

test('The Pages workflow accepts the release archive and rejects a missing isolation worker', async t => {
  const { folder, result } = await release(t);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(read(join(folder, 'calls')), 'release upload\nworkflow run\n');

  // The runner has no checkout. Exercise its standalone unpack step on the local archive.
  const { unpack, run } = workflow(folder);
  const accepted = run(unpack);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.ok(readFileSync(join(folder, 'site/cauldron-extension.zip')).equals(readFileSync(join(folder, 'editor/dist/web/cauldron-extension.zip'))));
  rmSync(join(folder, 'site/cauldron-isolate.js'));
  const partial = run('COPYFILE_DISABLE=1 tar -czf cauldron-pages.tar.gz -C site .');
  assert.equal(partial.status, 0, partial.stderr);
  rmSync(join(folder, 'site'), { recursive: true });
  const rejected = run(unpack);
  assert.equal(rejected.status, 1, rejected.stdout);
  assert.match(rejected.stderr, /Missing cauldron-isolate\.js/);
});

test('The Pages release archive preserves the site without local metadata', async t => {
  const { folder, result } = await release(t, web => {
    writeFileSync(join(web, 'assets', 'long'.repeat(30) + ' path.txt'), 'long path');
  });
  assert.equal(result.status, 0, result.stderr);
  const web = 'editor/dist/web';
  execFileSync(process.execPath, [packager, 'site', '--web', web, '--require-bridge',
    '--zip', web + '/cauldron-extension.zip'], { cwd: folder });
  execFileSync('python3', ['-I', '-c', `
from pathlib import Path
import tarfile

site = Path('site')
expected = {'.': site, **{'./' + str(p.relative_to(site)): p for p in site.rglob('*')}}
with tarfile.open('cauldron-pages.tar.gz') as archive:
    for member in archive:
        assert not (member.uid or member.gid or member.uname or member.gname), 'local ownership'
        assert member.mtime == 0, 'local timestamp'
        assert set(member.pax_headers) <= {'path'}, 'extended metadata'
        path = expected.pop(member.name)
        if path.is_dir():
            assert member.isdir() and member.mode == 0o755
        else:
            assert member.isfile() and member.mode == 0o644
            assert archive.extractfile(member).read() == path.read_bytes()
    assert not expected, 'missing site entries'
`], { cwd: folder });
  const upload = readFileSync(join(folder, 'cauldron-pages.tar.gz'));
  assert.equal(upload[3], 0, 'gzip flags');
  assert.equal(upload.readUInt32LE(4), 0, 'gzip timestamp');
  execFileSync('python3', ['-I', 'tools/pages/archive.py', 'site', 'repeat.tar.gz'], { cwd: folder });
  assert.ok(upload.equals(readFileSync(join(folder, 'repeat.tar.gz'))));
});

test('Serve the same Bridge manifest and four downloads on localhost, root and project Pages', async t => {
  const { folder, web, output, pack } = build(t);
  await downloads(web);
  const result = pack();
  assert.equal(result.status, 0, result.stderr);
  for (const [directory, prefix] of [[web, '/'], [output, '/'], [folder, '/cauldron/']]) {
    if (prefix !== '/') cpSync(output, join(directory, 'cauldron'), { recursive: true });
    const server = await startServer({ folder: directory, port: 0, cache: join(folder, '.cache') });
    try {
      const base = new URL(prefix, 'http://127.0.0.1:' + server.port);
      for (const name of readdirSync(join(web, 'bridge'))) {
        const response = await fetch(new URL('./bridge/' + name, base));
        assert.equal(response.status, 200, response.url);
        assert.equal(digest(await response.bytes()), digest(readFileSync(join(web, 'bridge', name))), name);
      }
      assert.equal((await fetch(new URL('/bridge', base))).status, 404);
    } finally {
      await server.close();
    }
  }
});

test('Pages previews reject a partial Bridge set, including a missing browser client', async t => {
  for (const file of ['bridge/installers.json', 'machine/bridge-client.wasm']) {
    const { web, output, pack } = build(t);
    await downloads(web);
    rmSync(join(web, file));
    const result = pack();
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes(file.split('/').at(-1)), result.stderr);
    assert.equal(existsSync(output), false);
  }
});

test('The release script blocks missing or stale Bridge assets before upload', async t => {
  for (const change of [
    web => rmSync(join(web, 'bridge'), { recursive: true }),
    web => rmSync(join(web, mac)),
    web => writeFileSync(join(web, mac), 'bad download'),
    web => execFileSync('zip', ['-qd', 'cauldron-extension.zip', mac], { cwd: web }),
    web => {
      const path = join(web, mac);
      const original = readFileSync(path);
      writeFileSync(path, 'old installer');
      execFileSync('zip', ['-q', 'cauldron-extension.zip', mac], { cwd: web });
      writeFileSync(path, original);
    },
  ]) {
    const { folder, result } = await release(t, change);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /bridge/i);
    assert.equal(existsSync(join(folder, 'calls')), false);
  }
});

test('The workflow refuses a partial Bridge release, changed bytes or a stale ZIP after download', async t => {
  const { folder, result } = await release(t);
  assert.equal(result.status, 0, result.stderr);
  const { unpack, run } = workflow(folder);
  const archive = readFileSync(join(folder, 'cauldron-pages.tar.gz'));
  for (const change of ['rm bridge/installers.json', 'rm ' + mac, 'echo corrupt > ' + mac, 'zip -qd cauldron-extension.zip ' + mac]) {
    writeFileSync(join(folder, 'cauldron-pages.tar.gz'), archive);
    const changed = run(unpack + change + '\nCOPYFILE_DISABLE=1 tar -czf ../cauldron-pages.tar.gz .');
    assert.equal(changed.status, 0, changed.stderr);
    rmSync(join(folder, 'site'), { recursive: true });
    const rejected = run(unpack);
    assert.equal(rejected.status, 1, rejected.stdout);
    assert.match(rejected.stderr, /bridge/i);
    rmSync(join(folder, 'site'), { recursive: true });
  }
});

test('A Pages preview without installers rejects a ZIP from a Bridge release', async t => {
  const { web, output } = build(t);
  await downloads(web);
  rmSync(join(web, 'bridge'), { recursive: true });
  const result = spawnSync(process.execPath, [packager, output, '--web', web, '--zip', join(web, 'cauldron-extension.zip')], { encoding: 'utf8' });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /Bridge files/);
  assert.equal(existsSync(output), false);
});
