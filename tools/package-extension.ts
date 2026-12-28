// Put the completed Chrome build next to the page. Run after both builds:
//   node tools/package-extension.ts
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';
import { checkBridgeBuilds } from './stage-bridge.mjs';

const root = join(import.meta.dirname, '..');
const source = join(root, 'extension/dist/chrome-mv3');
const web = join(root, 'editor/dist/web');
const target = join(web, 'cauldron-extension.zip');
// Use the same ZIP library as the extension build.
const { Zip, ZipDeflate, ZipPassThrough } = createRequire(join(root, 'extension/package.json'))('fflate');

function pack(fd: number): void {
  const files = readdirSync(source, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && !entry.name.endsWith('.map') && entry.name !== '.DS_Store')
    .map(entry => relative(source, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter(name => !name.startsWith('_metadata/'))
    .sort();
  if (!files.includes('manifest.json')) throw new Error(`Missing manifest.json in ${source}`);

  // Keep only one file in memory at a time. The editor and the machine are both large.
  const archive = new Zip((error: Error | null, bytes: Uint8Array) => {
    if (error) throw error;
    writeFileSync(fd, bytes);
  });
  for (const name of files) {
    const file = /\.(gz|zip|png|woff2)$/.test(name) ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 9 });
    file.mtime = '2000-01-01T00:00:00';
    archive.add(file);
    file.push(readFileSync(join(source, name)), true);
  }
  archive.end();
}

// A running server must never offer a partial download.
await checkBridgeBuilds(web, source);
mkdirSync(web, { recursive: true });
const temp = join(web, '..', `.cauldron-extension-${process.pid}.zip`);
const fd = openSync(temp, 'wx');
try {
  try {
    pack(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, target);
  console.log(relative(root, target));
} finally {
  rmSync(temp, { force: true });
}
