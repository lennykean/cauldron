// Both builds run from npm workspaces. Resolve relative release inputs from the repository root.
import { lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { packageBridge, verifyBridge } from './package-bridge.mjs';

function source() {
  const folder = process.env.CAULDRON_BRIDGE_INSTALLERS;
  if (folder === '') throw new Error('CAULDRON_BRIDGE_INSTALLERS needs an installer directory');
  return folder === undefined ? undefined : resolve(import.meta.dirname, '..', folder);
}

const present = path => lstatSync(path, { throwIfNoEntry: false });

// The ZIP writer includes regular files only.
function requireClient(folder) {
  const client = join(folder, 'machine/bridge-client.wasm');
  const info = present(client);
  if (!info?.isFile() || !info.size || !present(join(folder, 'machine'))?.isDirectory()) {
    throw new Error('Expected a nonempty regular file: ' + client);
  }
}

export async function stageBridge(folder, { page = false } = {}) {
  const input = source();
  const target = join(folder, 'bridge');
  if (!input && !present(target)) return;
  if (input && present(target) && (realpathSync(input) + sep).startsWith(realpathSync(target) + sep)) {
    throw new Error('Keep CAULDRON_BRIDGE_INSTALLERS outside the build output');
  }
  // Incremental web builds normally retain the ZIP. Never serve one from a different installer set.
  if (page) rmSync(join(folder, 'cauldron-extension.zip'), { force: true });
  rmSync(target, { recursive: true, force: true });
  if (!input) return;
  requireClient(folder);
  await packageBridge(input, target);
}

export async function checkBridgeBuilds(web, extension) {
  const input = source();
  const outputs = [web, extension].map(folder => join(folder, 'bridge'));
  if (!input) {
    if (outputs.some(present)) throw new Error('Set CAULDRON_BRIDGE_INSTALLERS or rebuild both outputs without Bridge installers');
    return;
  }
  const expected = await verifyBridge(input, { allowRaw: true });
  for (const folder of outputs) {
    if (!isDeepStrictEqual(await verifyBridge(folder), expected)) throw new Error(`Stale Bridge installers in ${folder}`);
  }
  requireClient(web);
  requireClient(extension);
  for (const file of ['bridge/installers.json', 'machine/bridge-client.wasm']) {
    const current = readFileSync(join(web, file));
    if (!current.length || !current.equals(readFileSync(join(extension, file)))) throw new Error(`Mismatched ${file}`);
  }
}

// Catch missing or partial releases before starting a full build.
if (import.meta.main && source()) {
  await verifyBridge(source(), { allowRaw: true });
}
