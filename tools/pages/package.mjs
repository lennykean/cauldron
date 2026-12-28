// Package a completed web build. Never write through its hard links to other builds.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { verifyBridge } from '../package-bridge.mjs';

const { values, positionals } = parseArgs({
  options: { zip: { type: 'string' }, web: { type: 'string' }, 'require-bridge': { type: 'boolean' } },
  allowPositionals: true,
});
if (positionals.length !== 1) throw new Error('Usage: node tools/pages/package.mjs OUTPUT [--zip FILE] [--web WEB_DIR] [--require-bridge]');
const source = resolve(values.web ?? join(import.meta.dirname, '../../editor/dist/web'));
const output = resolve(positionals[0]);
const files = new Map();
const limit = 1_000_000_000;
let bytes = 0;

function add(name, file) {
  const info = lstatSync(file);
  if (!info.isFile()) throw new Error(`Expected a regular file: ${file}`);
  bytes += info.size;
  if (bytes > limit) throw new Error('Pages site exceeds 1 GB including the optional ZIP');
  files.set(name, file);
}

function collect(dir, prefix = '') {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    const name = prefix + entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Unexpected symbolic link: ${name}`);
    if (entry.name.startsWith('.') || entry.name.endsWith('.map')) continue;
    if (entry.isDirectory()) collect(file, name + '/');
    else add(name, file);
  }
}

if (!lstatSync(source).isDirectory()) throw new Error('Expected a web build directory');
if ((realpathSync(dirname(output)) + sep).startsWith(realpathSync(source) + sep)) throw new Error('Output must be outside the web build');
for (const name of ['assets', 'editor', 'extensions', 'machine']) {
  const dir = join(source, name);
  if (!lstatSync(dir).isDirectory()) throw new Error(`Expected a directory: ${dir}`);
  collect(dir, name + '/');
}
const bridge = join(source, 'bridge');
const installers = lstatSync(bridge, { throwIfNoEntry: false });
if (!installers && values['require-bridge']) {
  throw new Error('Missing Bridge installers. Rebuild with CAULDRON_BRIDGE_INSTALLERS.');
}
if (installers) {
  await verifyBridge(bridge);
  collect(bridge, 'bridge/');
}
const roots = ['index.html', 'everything.html', 'everything-download.js'];
for (const name of roots) add(name, join(source, name));
if (values.zip !== undefined) {
  add('cauldron-extension.zip', resolve(values.zip));
  roots.push('cauldron-extension.zip');
}
// machine/build.ts allows partial builds. One missing emulator disables all
// of them, and a static site cannot pull the built-in terminal or tools.
const needDigest = new Set([
  'babayaga.wasm', 'emulator.wasm', 'emulator-96m.wasm', 'emulator-1g.wasm', 'emulator-3g.wasm',
  'images.wasm', 'translator.wasm', 'images/worker.js', 'program-worker.js', 'files-worker.js', 'translator.js',
]);
if (installers) needDigest.add('bridge-client.wasm');
const machineFiles = [
  ...needDigest, 'kernel-thread.js', 'disk-worker.js', 'packs-worker.js', 'packs-service.js',
  'terminal.json', 'terminal.tar', 'tools.json', 'tools.tar',
];
for (const name of [...roots, 'editor/open-editor.js', 'editor/webview/index.html', ...machineFiles.map(file => 'machine/' + file)]) {
  if (!files.has(name)) throw new Error(`Missing ${name}. Build the web page with the machine first.`);
  if (!lstatSync(files.get(name)).size) throw new Error(`Empty ${name}`);
}

const read = file => readFileSync(file, 'utf8');
const worker = read(join(import.meta.dirname, 'isolate.js'));
const start = read(join(import.meta.dirname, 'start.js'));
const build = /<meta name="build" content="([a-f0-9]{16})">/;
const original = build.exec(read(files.get('index.html')))?.[1];
const version = createHash('sha256').update(original ?? '').update(worker).update(start).update(read(import.meta.filename)).digest('hex').slice(0, 16);

function page(name) {
  let html = read(files.get(name));
  if (!original || build.exec(html)?.[1] !== original) throw new Error(`Missing or mismatched build number in ${name}`);
  if (name === 'index.html') {
    const marker = '<meta name="cauldron-host" content="server">';
    if (!html.includes(marker)) throw new Error('Rebuild editor/dist/web with static host support');
    html = html.replace(marker, '<meta name="cauldron-host" content="static">');
  }
  const modules = [...html.matchAll(/<script\b[^>]*type="module"[^>]*><\/script>/g)];
  const entry = /\bsrc="(\.\/assets\/[\w.-]+\.js)"/.exec(modules[0]?.[0] ?? '')?.[1];
  if (modules.length !== 1 || !entry || !files.has(entry.slice(2))) throw new Error(`Unexpected module entry in ${name}`);
  const script = start.replace('VERSION', version).replace('ENTRY', entry);
  return html.replace(build, `<meta name="build" content="${version}">`)
    .replace(modules[0][0], () => `<script type="module">\n${script}</script>`);
}

// The generated engine and kernel workers also contain root-relative proxy URLs.
// Give these two unavailable transports a non-network scheme in this copy only.
// The isolation worker must never handle requests outside its own directory.
function withoutProxies(file) {
  return read(file).replace(/(["'`])\/(git|registry)\/\1/g, '$1cauldron-static:/$2/$1');
}

// machine/build.ts records hashes of the machine's scripts and wasm. Verify
// both before updating the hashes of scripts changed in the static copy.
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function machineScript(file) {
  return withoutProxies(file).replace(/"([\w./-]+\.(?:js|wasm))"\s*:\s*"([a-f0-9]{64})"/g, (entry, name, expected) => {
    const script = files.get('machine/' + name);
    if (!script || digest(readFileSync(script)) !== expected) throw new Error(`Mismatched worker: ${name}`);
    needDigest.delete(name);
    if (name.endsWith('.wasm')) return entry;
    return entry.replace(expected, digest(withoutProxies(script)));
  });
}

const generated = new Map([
  ['.nojekyll', ''],
  ['cauldron-isolate.js', `// Build ${version}\n${worker}`],
  ['index.html', page('index.html')],
  ['everything.html', page('everything.html')],
]);
// The machine registers a narrower service worker for packs-worker.js. That
// worker has to supply the isolation headers in place of the page worker.
const packs = 'machine/packs-service.js';
generated.set(packs, `import '../cauldron-isolate.js';\n${withoutProxies(files.get(packs))}`);

// Chrome fetches opaque sandbox navigations outside the page service worker.
// Use credentialless frames there, keeping the sandbox and origin checks.
function sandbox(name, pattern, replacement) {
  const source = read(files.get(name));
  if (Array.from(source.matchAll(pattern)).length !== 1) throw new Error(`Unexpected sandbox in ${name}`);
  generated.set(name, source.replace(pattern, replacement));
}
sandbox('editor/vscode/out/vs/code/browser/chromeExtension/workbench.js',
  /([\w$]+)\.setAttribute\("class","web-worker-ext-host-iframe"\),\1\.setAttribute\("sandbox","allow-scripts"\)/g,
  '$&,$1.credentialless=true');
sandbox('editor/webview/host.js', /element\.src = contentPage\.href;/g, 'if (!hasOwnOrigin) element.credentialless = true;\n\t$&');

// A ZIP can come from another build. Check the extension entry points and compare the Bridge files with the site copy.
function checkExtensionZip() {
  const archive = join(output, 'cauldron-extension.zip');
  const entries = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8', maxBuffer: 8 << 20 }).split('\n');
  function entry(name) {
    if (entries.filter(file => file === name).length !== 1) throw new Error('Missing or duplicate extension ZIP entry: ' + name);
    const bytes = execFileSync('unzip', ['-p', archive, name], { maxBuffer: 32 << 20 });
    if (!bytes.length) throw new Error('Empty extension ZIP entry: ' + name);
    return bytes;
  }
  const manifest = entry('manifest.json').toString('utf8');
  let chrome;
  try {
    chrome = JSON.parse(manifest);
  } catch {
    throw new Error('Invalid manifest.json in extension ZIP');
  }
  const nonempty = value => typeof value === 'string' && value.trim();
  if (chrome?.manifest_version !== 3 || !nonempty(chrome.name) || !nonempty(chrome.version) ||
      chrome.background?.service_worker !== 'background.js' || chrome.side_panel?.default_path !== 'sidepanel.html') {
    throw new Error('Expected Cauldron Manifest V3 in extension ZIP');
  }
  for (const name of ['background.js', 'sidepanel.html', 'offscreen.html', 'editor.html', 'editor/open-editor.js',
    'machine/kernel-thread.js', 'machine/babayaga.wasm']) entry(name);
  const include = name => name.startsWith('bridge/') || (installers && name === 'machine/bridge-client.wasm');
  const expected = [...files.keys()].filter(include).sort();
  if (!isDeepStrictEqual(entries.filter(include).sort(), expected)) throw new Error('Mismatched Bridge files in the extension ZIP');
  for (const name of expected) {
    const bytes = readFileSync(join(output, name));
    if (!entry(name).equals(bytes)) throw new Error('Mismatched extension ZIP entry: ' + name);
  }
}

mkdirSync(output);
try {
  for (const [name, file] of files) {
    if (generated.has(name)) continue;
    const target = join(output, name);
    mkdirSync(dirname(target), { recursive: true });
    if (/^machine\/.*\.js$/.test(name)) writeFileSync(target, machineScript(file));
    else if (/^assets\/.*\.js$/.test(name)) writeFileSync(target, withoutProxies(file));
    else copyFileSync(file, target);
  }
  if (needDigest.size) throw new Error('Missing machine digest: ' + [...needDigest].join(', '));
  for (const [name, text] of generated) {
    mkdirSync(dirname(join(output, name)), { recursive: true });
    writeFileSync(join(output, name), text);
  }
  if (installers) await verifyBridge(join(output, 'bridge'));
  if (values.zip !== undefined) checkExtensionZip();
  bytes = 0;
  for (const name of new Set([...files.keys(), ...generated.keys()])) bytes += lstatSync(join(output, name)).size;
  if (bytes > limit) throw new Error(`Pages site exceeds 1 GB (${bytes} bytes)`);
  console.log(`Pages build ${version}, ${bytes} bytes in ${output}`);
} catch (error) {
  rmSync(output, { recursive: true, force: true });
  throw error;
}
