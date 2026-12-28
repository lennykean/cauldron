// Real-OPFS two-tab corruption & recovery test for VersionedStoreCore + AgentPreferencesStore:
// Two tabs A & B both observe v3 -> OPFS file becomes malformed:
// - Normal checkbox edit refuses without overwriting .json or writing .corrupt
// - First explicit recovery preserves exact raw bytes in .corrupt and advances past v3 (v4 + new epoch)
// - Second corruption incident + explicit recovery preserves .corrupt untouched and writes .corrupt.2

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { build } from 'vite';
import { chromePath } from '../../tools/chrome.ts';

const root = join(import.meta.dirname, '..');

async function buildBundle() {
  const outDir = mkdtempSync(join(tmpdir(), 'opfs-b-'));
  try {
    const entry = join(outDir, 'entry.ts');
    writeFileSync(
      entry,
      `
        import { AgentPreferencesStore } from ${JSON.stringify(join(root, 'web', 'agent-preferences.ts'))};
        (window as any).__stores = {
          agent: (folder: string) => new AgentPreferencesStore(folder),
        };
      `,
      'utf8',
    );
    await build({
      configFile: false,
      root: outDir,
      logLevel: 'silent',
      build: {
        outDir: join(outDir, 'dist'),
        emptyOutDir: true,
        minify: false,
        rollupOptions: { input: entry, output: { format: 'es', entryFileNames: 'bundle.js' } },
      },
    });
    return { outDir, js: readFileSync(join(outDir, 'dist', 'bundle.js'), 'utf8') };
  } catch (error) {
    rmSync(outDir, { recursive: true, force: true });
    throw error;
  }
}

test('real OPFS two-tab v3 -> corrupt leaves file untouched on refusal, preserves non-overwriting raw backups on explicit recoveries', async () => {
  let bundle;
  let profileDir;
  let server;
  let browser;
  let hasPrimaryError = false;

  try {
    bundle = await buildBundle();
    profileDir = mkdtempSync(join(tmpdir(), 'opfs-p-'));
    server = createServer((req, res) => {
      if (req.url === '/bundle.js') {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
        res.end(bundle.js);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><script type="module" src="/bundle.js"></script>');
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/`;

    browser = await puppeteer.launch({
      executablePath: await chromePath(),
      headless: true,
      userDataDir: profileDir,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const tabA = await browser.newPage();
    const tabB = await browser.newPage();
    await Promise.all([tabA.goto(url, { waitUntil: 'networkidle0' }), tabB.goto(url, { waitUntil: 'networkidle0' })]);

    await tabA.evaluate(() => {
      window.__a = window.__stores.agent('cauldron');
    });
    await tabB.evaluate(() => {
      window.__b = window.__stores.agent('cauldron');
    });

    const v3 = await tabA.evaluate(async () => {
      await window.__a.mutateVersioned({ kind: 'addCommand', name: 'Bot 1', command: 'node bot1.mjs' });
      return await window.__a.mutateVersioned({ kind: 'setHarness', id: 'claude', patch: { arguments: '--v2' } });
    });
    assert.equal(v3.version, 2);

    // Second window (Tab B) toggles an unrelated option -> Tab A's saved command MUST survive on disk and in both tabs.
    const v3FromB = await tabB.evaluate(async () => {
      return await window.__b.mutateVersioned({ kind: 'setHarness', id: 'codex', patch: { connectMcp: true } });
    });
    assert.equal(v3FromB.version, 3);
    assert.equal(v3FromB.preferences.commands.length, 1);
    assert.equal(v3FromB.preferences.commands[0]?.name, 'Bot 1');
    await tabA.waitForFunction(() => window.__a.current.commands.length === 1 && window.__a.current.harnesses.codex?.connectMcp === true);
    await tabB.waitForFunction(() => window.__b.current.commands.length === 1 && window.__b.current.harnesses.codex?.connectMcp === true);

    // Corrupt the OPFS file with raw bytes (including non-UTF-8 prefix).
    await tabA.evaluate(async () => {
      const rootDir = await navigator.storage.getDirectory();
      const fh = await rootDir.getFileHandle('cauldron-agent-preferences.cauldron.json', { create: true });
      const w = await fh.createWritable();
      await w.write(new Uint8Array([0xff, 0xfe, 0x7b, 0x62, 0x61, 0x64, 0x31]));
      await w.close();
    });

    // Normal refused edit MUST leave original file untouched and write NO .corrupt file.
    const checkboxAttempt = await tabA.evaluate(async () => {
      try {
        await window.__a.mutateVersioned({ kind: 'setHarness', id: 'claude', patch: { enabled: false } });
        return { ok: true };
      } catch (e) {
        const rootDir = await navigator.storage.getDirectory();
        const rawBytes = Array.from(
          new Uint8Array(await (await (await rootDir.getFileHandle('cauldron-agent-preferences.cauldron.json')).getFile()).arrayBuffer()),
        );
        let hasCorrupt = true;
        try {
          await rootDir.getFileHandle('cauldron-agent-preferences.cauldron.corrupt');
        } catch {
          hasCorrupt = false;
        }
        return { ok: false, name: e.name, message: e.message, rawBytes, hasCorrupt };
      }
    });
    assert.deepEqual(checkboxAttempt, {
      ok: false,
      name: 'CorruptStoreError',
      message: 'Agent preferences unreadable.',
      rawBytes: [0xff, 0xfe, 0x7b, 0x62, 0x61, 0x64, 0x31],
      hasCorrupt: false,
    });

    // First explicit recovery advances past v3 -> v4 and preserves exact raw bytes in .corrupt.
    const recovered = await tabA.evaluate(async () => {
      return await window.__a.mutateVersioned(
        { kind: 'setHarness', id: 'claude', patch: { arguments: '--recovered' } },
        { recover: true },
      );
    });
    assert.equal(recovered.version, 4);

    await tabB.waitForFunction(
      () =>
        window.__b.current.harnesses.claude?.arguments === '--recovered' &&
        window.__b.current.commands.length === 0,
      { timeout: 5_000 },
    );

    // Second corruption incident + explicit recovery preserves .corrupt untouched and saves .corrupt.2.
    await tabA.evaluate(async () => {
      const rootDir = await navigator.storage.getDirectory();
      const fh = await rootDir.getFileHandle('cauldron-agent-preferences.cauldron.json', { create: true });
      const w = await fh.createWritable();
      await w.write(new Uint8Array([0x80, 0x81, 0x7b, 0x32]));
      await w.close();
    });
    const recovered2 = await tabB.evaluate(async () => {
      return await window.__b.mutateVersioned(
        { kind: 'addCommand', name: 'After Recovery', command: 'node fresh.mjs' },
        { recover: true },
      );
    });
    assert.equal(recovered2.version, 5);

    await tabA.reload({ waitUntil: 'networkidle0' });
    const freshCheck = await tabA.evaluate(async () => {
      const store = window.__stores.agent('cauldron');
      const loaded = await store.loadSafe();
      const rootDir = await navigator.storage.getDirectory();
      const disk = JSON.parse(await (await (await rootDir.getFileHandle('cauldron-agent-preferences.cauldron.json')).getFile()).text());
      const bak1 = Array.from(
        new Uint8Array(await (await (await rootDir.getFileHandle('cauldron-agent-preferences.cauldron.corrupt')).getFile()).arrayBuffer()),
      );
      const bak2 = Array.from(
        new Uint8Array(await (await (await rootDir.getFileHandle('cauldron-agent-preferences.cauldron.corrupt.2')).getFile()).arrayBuffer()),
      );
      return { loaded, diskVersion: disk.version, bak1, bak2 };
    });
    assert.equal(freshCheck.loaded.version, 5);
    assert.equal(freshCheck.diskVersion, 5);
    assert.equal(freshCheck.loaded.preferences.commands[0]?.name, 'After Recovery');
    assert.deepEqual(freshCheck.bak1, [0xff, 0xfe, 0x7b, 0x62, 0x61, 0x64, 0x31]);
    assert.deepEqual(freshCheck.bak2, [0x80, 0x81, 0x7b, 0x32]);
  } catch (error) {
    hasPrimaryError = true;
    throw error;
  } finally {
    const cleanupErrors = [];
    if (browser) {
      try {
        await browser.close();
      } catch (err) {
        cleanupErrors.push(err);
      }
    }
    if (server) {
      try {
        await new Promise((resolve) => server.close(() => resolve()));
      } catch (err) {
        cleanupErrors.push(err);
      }
    }
    if (profileDir) {
      try {
        rmSync(profileDir, { recursive: true, force: true });
      } catch (err) {
        cleanupErrors.push(err);
      }
    }
    if (bundle?.outDir) {
      try {
        rmSync(bundle.outDir, { recursive: true, force: true });
      } catch (err) {
        cleanupErrors.push(err);
      }
    }
    if (!hasPrimaryError && cleanupErrors.length > 0) {
      throw cleanupErrors[0];
    }
  }
});
