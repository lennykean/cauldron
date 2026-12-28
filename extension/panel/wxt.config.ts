import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'wxt';
import { buildExtensions } from '../build.ts';
import { buildMachine } from '../../editor/web/build.ts';
import { stageBridge } from '../../tools/stage-bridge.mjs';

const editorRoot = path.resolve(import.meta.dirname, '../../editor');
const editorDist = path.join(editorRoot, 'dist/editor');
const editorManifest = JSON.parse(fs.readFileSync(path.join(editorRoot, 'page/manifest.json'), 'utf8'));

function linkOrCopyFolder(from: string, to: string): void {
  fs.rmSync(to, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  for (const entry of fs.readdirSync(from, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const source = path.join(entry.parentPath, entry.name);
    const target = path.join(to, path.relative(from, source));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.linkSync(source, target);
    } catch {
      fs.copyFileSync(source, target);
    }
  }
}

export default defineConfig({
  srcDir: 'src',
  publicDir: 'public',
  // The dialog of "Load unpacked" does not show folders that begin with a dot, as WXT's own does.
  outDir: '../dist',
  modules: ['@wxt-dev/module-react'],
  imports: false,
  manifest: {
    ...editorManifest,
    name: 'Cauldron',
    description: 'Containers and editor.',
    // The engine is built for this version, see machine/build.ts.
    minimum_chrome_version: '137',
    // `offscreen` runs the containers without a window, and `background` keeps Chrome open for them. Scry needs the
    // two about requests, see scry/README.md.
    permissions: [...new Set(['sidePanel', 'storage', 'offscreen', 'background', 'unlimitedStorage', 'webRequest', 'declarativeNetRequestWithHostAccess', ...(editorManifest.permissions ?? [])])],
    // Images come straight from registries, and containers reach every site through Scry.
    host_permissions: ['http://*/*', 'https://*/*'],
    icons: {
      16: 'icons/stopped-16.png',
      32: 'icons/stopped-32.png',
      48: 'icons/stopped-48.png',
      128: 'icons/stopped-128.png',
    },
    action: {
      default_title: 'Cauldron — Stopped',
      default_icon: {
        16: 'icons/stopped-16.png',
        32: 'icons/stopped-32.png',
        48: 'icons/stopped-48.png',
        128: 'icons/stopped-128.png',
      },
    },
  },
  hooks: {
    async 'build:done'(wxt) {
      if (!fs.existsSync(path.join(editorDist, 'open-editor.js'))) {
        throw new Error(`The editor is not built. Run "npm run setup && npm run build" in ${editorRoot} first.`);
      }
      linkOrCopyFolder(editorDist, path.join(wxt.config.outDir, 'editor'));
      await buildExtensions(path.join(wxt.config.outDir, 'extensions'));
      await buildMachine(wxt.config.outDir);
      await stageBridge(wxt.config.outDir);
    },
  },
  // The engine's worker loads its parts when it needs them.
  vite: () => ({ worker: { format: 'es' } }),
  // `npm run dev` rebuilds on every change, but does not open a browser of its own.
  webExt: { disabled: true },
  dev: { server: { host: '127.0.0.1' } },
});
