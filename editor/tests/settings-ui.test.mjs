// Isolated Puppeteer UI test for the dedicated Cauldron Settings editor tab (SettingsView).
// Uses simulated desktop host answers, an idle recorder and locked Home data with
// no engine/container connection. Distinct from actual OPFS storage tests
// (editor/tests/opfs-versioned-store.test.mjs).

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { build } from 'vite';
import { chromePath } from '../../tools/chrome.ts';

const repoRoot = join(import.meta.dirname, '../..');

async function buildUiBundle() {
  const outDir = mkdtempSync(join(tmpdir(), 'sui-b-'));
  try {
    const entry = join(outDir, 'entry.tsx');
    writeFileSync(
      entry,
      `
        import React, { useState } from 'react';
        import { createRoot } from 'react-dom/client';
        import ${JSON.stringify(join(repoRoot, 'desktop/src/styles/base.css'))};
        import { HostContext, type Host } from ${JSON.stringify(join(repoRoot, 'desktop/src/host/host.ts'))};
        import { EngineContext } from ${JSON.stringify(join(repoRoot, 'desktop/src/model/engine.ts'))};
        import { MachineRecorder } from ${JSON.stringify(join(repoRoot, 'desktop/src/model/machine.ts'))};
        import { SettingsView } from ${JSON.stringify(join(repoRoot, 'desktop/src/views/settings/settings-view.tsx'))};
        import { DEFAULT_HARNESS_ADAPTERS, applyAgentPreferencesMutation } from ${JSON.stringify(join(repoRoot, 'editor/web/agent-preferences-model.ts'))};

        const container = document.getElementById('app')!;
        let root = createRoot(container);
        (window as any).__adapters = DEFAULT_HARNESS_ADAPTERS;
        (window as any).__applyMutation = applyAgentPreferencesMutation;
        const unexpectedCalls: string[] = [];
        (window as any).__unexpectedCalls = unexpectedCalls;

        (window as any).__mountSettings = (config: { widthPx?: number }) => {
          root.unmount();
          root = createRoot(container);
          const ctrl = (window as any).__simHost;
          const recorder = new MachineRecorder();
          recorder.supported.set(false);
          const engine = {
            hold: () => ({ value: recorder, release() {} }),
            // A partial search for "co" can briefly select Bind mounts.
            cauldron: { logins: {
              follow({ signal }: { signal: AbortSignal }) {
                return new ReadableStream({
                  start(stream) {
                    stream.enqueue({ lock: 'closed', logins: [] });
                    signal.addEventListener('abort', () => stream.close(), { once: true });
                  },
                });
              },
            } },
          };
          const host: Host = {
            channel: { send() { unexpectedCalls.push('engine'); }, close() {}, onMessage() {}, onClose() {} },
            home: undefined,
            bridgeCommand: undefined,
            place: undefined,
            onShow() {},
            do(action) { unexpectedCalls.push(action.action); },
            ask(question, about) {
              if (question === 'environmentSettings' && !Object.keys(about).length) return Promise.resolve({ saveEverything: false });
              if (question === 'browserExtension' && !Object.keys(about).length) return Promise.resolve('unavailable');
              if (question !== 'agentPreferences' && question !== 'updateAgentPreferences') {
                unexpectedCalls.push(question);
                return Promise.resolve(undefined);
              }
              return ctrl.ask(question, about);
            },
            remember() {},
            title(t) { ctrl.lastTitle = t; },
          };

          function Harness() {
            const [shownAt, setShownAt] = useState(1);
            (window as any).__bumpShownAt = () => setShownAt((n) => n + 1);
            return React.createElement(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '8px', height: '100vh' } },
              React.createElement('input', {
                id: 'external-input',
                type: 'text',
                'aria-label': 'External editor input',
              }),
              React.createElement(
                'div',
                {
                  id: 'settings-frame',
                  style: {
                    width: (config.widthPx ?? 700) + 'px',
                    height: '520px',
                    border: '1px solid #333',
                    overflow: 'hidden',
                  },
                },
                React.createElement(
                  HostContext.Provider,
                  { value: host },
                  React.createElement(EngineContext.Provider, { value: engine },
                    React.createElement(SettingsView, { shownAt })),
                ),
              ),
            );
          }

          root.render(React.createElement(Harness));
        };
      `,
      'utf8',
    );
    await build({
      configFile: false,
      root: outDir,
      logLevel: 'silent',
      esbuild: { jsx: 'automatic' },
      resolve: {
        alias: {
          '@cauldron/api-client': join(repoRoot, 'extension/api-client/src/index.ts'),
          '@cauldron/shared': join(repoRoot, 'extension/shared/src/index.ts'),
          '@vscode/codicons': join(repoRoot, 'desktop/node_modules/@vscode/codicons'),
          react: join(repoRoot, 'desktop/node_modules/react'),
          'react-dom': join(repoRoot, 'desktop/node_modules/react-dom'),
        },
      },
      build: {
        outDir: join(outDir, 'dist'),
        emptyOutDir: true,
        minify: false,
        cssCodeSplit: false,
        rollupOptions: {
          input: entry,
          output: {
            format: 'es',
            entryFileNames: 'bundle.js',
            assetFileNames: 'bundle.[ext]',
          },
        },
      },
    });
    return {
      outDir,
      js: readFileSync(join(outDir, 'dist', 'bundle.js'), 'utf8'),
      css: readFileSync(join(outDir, 'dist', 'bundle.css'), 'utf8'),
    };
  } catch (error) {
    rmSync(outDir, { recursive: true, force: true });
    throw error;
  }
}

test('isolated SettingsView UI (simulated desktop host answers): agent settings, focus, read failures, bounded reread, duplicate-name savedCommandId and layout', async () => {
  let bundle;
  let profileDir;
  let server;
  let browser;
  let hasPrimaryError = false;

  try {
    bundle = await buildUiBundle();
    profileDir = mkdtempSync(join(tmpdir(), 'sui-p-'));
    server = createServer((req, res) => {
      if (req.url === '/bundle.js') {
        res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
        res.end(bundle.js);
        return;
      }
      if (req.url === '/bundle.css') {
        res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
        res.end(bundle.css);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<!doctype html><html><head><link rel="stylesheet" href="/bundle.css"></head><body style="margin:0;background:#1e1e1e;color:#ccc"><div id="app"></div><script type="module" src="/bundle.js"></script></body></html>',
      );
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
    const page = await browser.newPage();
    await page.setViewport({ width: 900, height: 700 });
    await page.goto(url, { waitUntil: 'networkidle0' });

    const search = '#settings-frame input[type="search"][placeholder="Search settings"]';
    const rail = '#settings-frame nav[aria-label="Settings"]';
    const headings = ['Storage and startup', 'Variables', 'Bind mounts', 'Resources', 'Bridge', 'Agents'];
    const current = `${rail} button[aria-current="true"]`;
    const agent = '#settings-frame section[aria-labelledby="agent-name"]';
    const nameInput = '#settings-frame input[placeholder="Optional"]';
    const field = (label) => `${agent} textarea[aria-label="${label}"]`;
    const start = field('Start Command');
    const alert = '#settings-frame [role="alert"]';
    const control = (role, name) => `::-p-aria([name="${name}"][role="${role}"])`;
    const enabled = control('checkbox', 'Enabled');
    const mcp = control('checkbox', 'Use Cauldron MCP');
    const railLabels = () => page.$$eval(`${rail} :is(h2, button)`, nodes =>
      nodes.map(el => el.checkVisibility() && el.innerText.trim()));
    const clickButton = async (name, text = name) => {
      const button = await page.waitForSelector(control('button', name), { visible: true });
      assert.equal(await button.evaluate(el => el.innerText.trim()), text);
      assert.equal(await button.evaluate(el => el.disabled), false, `${name} disabled`);
      await button.click();
    };
    const addAgent = async () => {
      await clickButton('Add Agent');
      await page.waitForSelector(`${nameInput}:focus`);
    };
    const replace = async (selector, value) => {
      await page.focus(selector);
      await page.$eval(selector, input => input.select());
      if (value) await page.keyboard.type(value);
      else await page.keyboard.press('Backspace');
    };
    const fillCommands = async (values) => {
      await replace(field('Install Command'), values.installCommand);
      await replace(field('Install arguments'), values.installArguments);
      await replace(start, values.command);
      await replace(field('Start arguments'), values.arguments);
    };
    const checkToggles = async (isEnabled, connectMcp) => {
      const checks = await page.$$eval(`${agent} input[type="checkbox"]`, inputs => inputs.map(input => {
        const label = input.closest('label');
        return [label.checkVisibility() && label.innerText.trim(), input.checked];
      }));
      assert.deepEqual(checks, [
        ['Enabled', isEnabled],
        ...(connectMcp === undefined ? [] : [['Use Cauldron MCP', connectMcp]]),
      ]);
    };
    const checkForm = async (values, name) => {
      await page.waitForSelector(start, { visible: true });
      const fields = await page.$$eval(`${agent} label :is(input[type="text"], textarea)`, inputs => inputs.map(input => {
        const label = input.closest('label').querySelector('span');
        return [input.checkVisibility() && label.checkVisibility() && label.innerText.trim(), input.getAttribute('aria-label'), input.value];
      }));
      assert.deepEqual(fields, [
        ...(name !== undefined ? [['Name', null, name]] : []),
        ['Install Command', 'Install Command', values.installCommand ?? ''],
        ['Arguments', 'Install arguments', values.installArguments ?? ''],
        ...(values.supportsMcp ? [['MCP Install Command', 'MCP Install Command', values.mcpInstallCommand ?? '']] : []),
        ['Start Command', 'Start Command', values.command],
        ['Arguments', 'Start arguments', values.arguments ?? ''],
      ]);
    };
    const checkAlert = async (message) => {
      await page.waitForSelector(alert, { visible: true });
      assert.deepEqual(await page.$$eval(alert, nodes => nodes.map(node => node.innerText.trim())), [message]);
    };

    // Confirm --vscode-button-secondaryBorder is present in the bundled CSS (approved 090f85cef styling).
    assert.match(bundle.css, /--vscode-button-secondaryBorder/);

    // A delayed first read must leave the next keystroke in the external editor.
    await page.evaluate(() => {
      const adapters = window.__adapters;
      window.__simHost = {
        ask(question) {
          if (question === 'agentPreferences') {
            return new Promise((resolve) => {
              window.__resolveDelayedRead = () =>
                resolve({ version: 0, seq: 1, epoch: 'default', preferences: { harnesses: {}, commands: [] }, adapters });
            });
          }
          return Promise.resolve(undefined);
        },
      };
      window.__mountSettings({ widthPx: 700 });
    });

    await page.waitForSelector(`${rail} [aria-busy="true"]`);
    assert.deepEqual(await railLabels(), headings);
    assert.equal(await page.$(agent), null, 'loading must not expose default agent controls');

    await page.focus('#external-input');
    await page.keyboard.type('keep');
    await page.evaluate(() => window.__resolveDelayedRead());
    await page.waitForSelector(`${rail} button[aria-label="Claude Code"]`, { visible: true });
    await page.keyboard.type('!');
    const afterDelayed = await page.evaluate(() => ({
      activeId: document.activeElement?.id ?? '',
      externalVal: document.getElementById('external-input')?.value ?? '',
    }));
    assert.equal(afterDelayed.activeId, 'external-input', 'delayed first read must not steal focus from external field');
    assert.equal(afterDelayed.externalVal, 'keep!');

    // A failed first read must not offer defaults for editing.
    await page.evaluate(() => {
      window.__simHost = { ask: () => Promise.resolve(undefined) };
      window.__mountSettings({ widthPx: 700 });
    });
    await checkAlert('Agent preferences unreadable.');
    assert.deepEqual(await railLabels(), headings);
    assert.equal(await page.$(agent), null, 'unreadable preferences must not expose default agent controls');

    // Search owns initial focus. A refresh must leave the current draft and focus alone.
    await page.evaluate(() => {
      const adapters = window.__adapters;
      let reads = 0;
      window.__simHost = {
        recordedUpdates: [],
        get reads() {
          return reads;
        },
        ask(question, about) {
          if (question === 'agentPreferences') {
            reads++;
            if (this.failRead) return Promise.resolve(undefined);
            return Promise.resolve({
              version: 1,
              seq: reads,
              epoch: 'epoch-1',
              preferences: { harnesses: {}, commands: [] },
              adapters,
            });
          }
          this.recordedUpdates.push(about);
          return Promise.resolve({
            ok: false, error: 'Save failed.', version: 1, seq: reads, epoch: 'epoch-1',
            preferences: { harnesses: {}, commands: [] }, adapters,
          });
        },
      };
      window.__mountSettings({ widthPx: 700 });
    });
    await page.waitForSelector(`${search}:focus`, { visible: true });
    assert.equal(await page.$eval(search, el => el.getAttribute('aria-label')), 'Search settings');
    assert.equal(await page.$eval('#settings-frame', frame => frame.querySelector('input, button') === document.activeElement), true);
    const presets = await page.evaluate(() => window.__adapters);
    assert.deepEqual(presets.map(p => p.name), ['Claude Code', 'Codex', 'OpenCode', 'Antigravity']);
    const allLabels = [...headings, ...presets.map(p => p.name), 'Add Agent'];
    assert.deepEqual(await railLabels(), allLabels);
    await page.keyboard.type('cOdEx');
    assert.deepEqual(await railLabels(), ['Bind mounts', 'Agents', 'Codex']);
    assert.equal(await page.$eval(`${search} + [role="status"]`, el => el.innerText.trim()), '2 results');
    await checkForm(presets[1]);
    assert.equal(await page.$eval(search, el => el === document.activeElement), true);
    await replace(search, '');
    assert.deepEqual(await railLabels(), allLabels);
    const presetMcp = [true, false, false, false];
    for (const [index, preset] of presets.entries()) {
      await clickButton(preset.name);
      assert.equal(await page.$eval(current, el => el.innerText.trim()), preset.name);
      assert.equal(await page.$eval('#agent-name', el => el.innerText.trim()), preset.name);
      await checkForm(preset);
      await checkToggles(true, presetMcp[index]);
      assert.deepEqual(await page.$$eval(`${agent} button`, buttons => buttons.map(el =>
        [el.innerText.trim(), el.disabled])), [['Save', true], ['Cancel', true], ['Remove', false]]);
      assert.equal(await page.$eval(control('button', `Remove ${preset.name}`), el => el.innerText.trim()), 'Remove');
    }
    assert.equal(await page.$eval(rail, nav =>
      nav.getBoundingClientRect().right <= document.getElementById('agent-name').getBoundingClientRect().left), true);

    // A preset is editable directly. Cancel restores the saved command without a write.
    await replace(start, 'temporary');
    assert.equal(await page.$eval(current, el => el.getAttribute('aria-description')), 'Unsaved changes');
    await clickButton('Claude Code');
    await checkForm(presets[0]);
    await clickButton('Antigravity');
    await checkForm({ ...presets.at(-1), command: 'temporary' });
    assert.equal(await page.$eval(control('button', 'Remove Antigravity'), el => el.disabled), true);
    await clickButton('Cancel');
    await page.waitForSelector(`${current}:focus`);
    await checkForm(presets.at(-1));
    await addAgent();
    await page.keyboard.type('Draft Name');
    await page.evaluate(() => {
      window.__bumpShownAt();
      window.dispatchEvent(new Event('focus'));
    });
    await page.waitForFunction(() => window.__simHost.reads >= 3);
    await page.keyboard.type(' Still');
    const nameFocusCheck = await page.evaluate(() => ({
      placeholder: document.activeElement?.getAttribute('placeholder'),
      value: document.activeElement?.value,
    }));
    assert.equal(nameFocusCheck.placeholder, 'Optional', 'refresh must not reclaim focus from Name');
    assert.equal(nameFocusCheck.value, 'Draft Name Still');

    await page.evaluate(() => {
      window.__simHost.failRead = true;
      window.__bumpShownAt();
    });
    await checkAlert('Agent preferences unreadable.');
    assert.equal(await page.$eval(`${nameInput}:focus`, input => input.value), 'Draft Name Still');
    await page.evaluate(() => {
      window.__simHost.failRead = false;
      window.__bumpShownAt();
    });
    await page.waitForSelector(alert, { hidden: true });

    // Invalid commands stay local. A rejected write keeps the corrected draft available.
    await clickButton('Save');
    await checkAlert('Command required.');
    assert.equal(await page.$eval(start, input => input.getAttribute('aria-invalid')), 'true');
    await replace(start, 'node "unclosed');
    await page.keyboard.press('Enter');
    await checkAlert('Unclosed quotation mark.');
    assert.equal(await page.$eval(start, input => document.getElementById(input.getAttribute('aria-describedby'))?.innerText),
      'Unclosed quotation mark.');
    assert.deepEqual(await page.evaluate(() => window.__simHost.recordedUpdates), []);
    await replace(start, 'node draft.mjs');
    await page.waitForSelector(alert, { hidden: true });
    await clickButton('Save');
    await checkAlert('Save failed.');
    assert.deepEqual(await page.evaluate(() => window.__simHost.recordedUpdates), [
      { kind: 'addCommand', name: 'Draft Name Still', command: 'node draft.mjs' },
    ]);
    assert.equal(await page.$eval(nameInput, input => input.value), 'Draft Name Still');
    assert.equal(await page.$eval(start, input => input.value), 'node draft.mjs');
    await clickButton('Cancel');
    await page.waitForSelector(alert, { hidden: true });

    // An ambiguous snapshot without seq triggers just one authoritative reread.
    await page.evaluate(() => {
      const adapters = window.__adapters;
      let readCount = 0;
      window.__simHost = {
        get readCount() {
          return readCount;
        },
        ask(question) {
          if (question === 'agentPreferences') {
            readCount++;
            if (readCount === 1) {
              return Promise.resolve({ version: 2, seq: 3, epoch: 'epoch-1', preferences: { harnesses: {}, commands: [] }, adapters });
            }
            // Subsequent authoritative reread STILL returns ambiguous snapshot without seq -> must stop after 1 reread!
            return Promise.resolve({ version: 4, epoch: 'epoch-0', preferences: { harnesses: {}, commands: [] }, adapters });
          }
          if (question === 'updateAgentPreferences') {
            return Promise.resolve({
              ok: true,
              version: 4,
              epoch: 'epoch-0',
              preferences: { harnesses: {}, commands: [] },
              adapters,
            });
          }
          return Promise.resolve(undefined);
        },
      };
      window.__mountSettings({ widthPx: 700 });
    });
    await clickButton('Claude Code');
    await page.waitForSelector(enabled, { visible: true });
    await page.click(enabled);
    await new Promise((r) => setTimeout(r, 200));
    const boundedReads = await page.evaluate(() => window.__simHost.readCount);
    assert.equal(boundedReads, 2, 'ambiguous snapshot must trigger at most 1 reread (1 initial + 1 reread, never loop)');

    // Another window added a Bot first. The host's savedCommandId must select this window's Bot.
    await page.evaluate(() => {
      const adapters = window.__adapters;
      let seq = 1;
      const recordedUpdates = [];
      let prefs = { harnesses: {}, commands: [] };
      window.__simHost = {
        recordedUpdates,
        ask(question, about) {
          if (question === 'agentPreferences') {
            return Promise.resolve({ version: seq, seq, epoch: 'epoch-1', preferences: prefs, adapters });
          }
          if (question === 'updateAgentPreferences') {
            recordedUpdates.push(about);
            seq++;
            let savedCommandId;
            if (about.kind === 'addCommand') {
              prefs = window.__applyMutation(prefs, { kind: 'addCommand', name: 'Bot', command: 'node bot-b.mjs' },
                adapters, () => 'other-win-id');
              savedCommandId = 'this-win-id';
            } else if (about.kind === 'updateCommand') {
              savedCommandId = about.id;
            }
            prefs = window.__applyMutation(prefs, about, adapters, () => savedCommandId);
            return Promise.resolve({
              ok: true, version: seq, seq, epoch: 'epoch-1', savedCommandId, preferences: prefs, adapters,
            });
          }
          return Promise.resolve(undefined);
        },
      };
      window.__mountSettings({ widthPx: 700 });
    });
    const added = {
      installCommand: 'setup-bot', installArguments: 'add "bot a"',
      command: 'node bot-a.mjs', arguments: '--mode local',
    };
    await addAgent();
    await page.keyboard.type('Bot');
    await fillCommands(added);
    await page.keyboard.press('Enter');
    await page.waitForSelector(`${current}[aria-label="Bot"]:focus`);
    assert.deepEqual(await page.$$eval(`${rail} button[aria-label="Bot"]`, rows =>
      rows.map(el => [el.innerText.trim(), el === document.activeElement])), [['Bot', false], ['Bot', true]]);
    await checkForm(added, 'Bot');
    await checkToggles(true);
    await page.keyboard.press('Tab');
    assert.equal(await page.$eval(control('button', 'Add Agent'), el => el === document.activeElement), true);
    await page.keyboard.press('Tab');
    assert.equal(await page.$eval(enabled, el => el === document.activeElement), true);
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.__simHost.recordedUpdates.length === 2);
    const secondUpdate = await page.evaluate(() => window.__simHost.recordedUpdates[1]);
    assert.deepEqual(secondUpdate, { kind: 'updateCommand', id: 'this-win-id', enabled: false });

    // Rename the disabled duplicate and reopen both commands from the saved snapshot.
    const edited = {
      installCommand: 'setup-local', installArguments: 'add "local bot" --dev',
      command: 'local-bot', arguments: '--name "two words" ""',
    };
    await checkToggles(false);
    await checkForm(added, 'Bot');
    // Replacing the matched command keeps the same editor during typing and after Save.
    await replace(search, 'node bot-a.mjs');
    assert.deepEqual(await railLabels(), ['Agents', 'Bot']);
    await replace(nameInput, 'Local');
    await fillCommands(edited);
    await clickButton('Save');
    const local = control('button', 'Local');
    await page.waitForSelector(local, { visible: true });
    await page.waitForSelector(`${current}[aria-label="Local"]:focus`);
    assert.equal(await page.$eval(search, input => input.value), '');
    await clickButton('Bot');
    await checkForm({ command: 'node bot-b.mjs' }, 'Bot');
    await checkToggles(true);
    await clickButton('Local');
    await checkForm(edited, 'Local');
    await checkToggles(false);
    await clickButton('Remove Local', 'Remove');
    await page.waitForSelector(local, { hidden: true });
    await clickButton('Bot');
    await checkForm({ command: 'node bot-b.mjs' }, 'Bot');
    await checkToggles(true);

    // Preset edits survive an enable cycle and Remove/Restore, including the MCP override.
    const presetEdit = {
      installCommand: 'setup-preset', installArguments: '--path "test folder"',
      command: 'local-preset', arguments: '--label "test agent" ""',
    };
    await clickButton('Claude Code');
    await checkForm(presets[0]);
    await fillCommands(presetEdit);
    await clickButton('Save');
    await checkForm({ ...presets[0], ...presetEdit });
    await page.click(mcp);
    await checkToggles(true, false);
    await page.click(enabled);
    await page.waitForSelector(mcp, { hidden: true });
    await checkToggles(false);
    await page.click(enabled);
    await page.waitForSelector(mcp, { visible: true });
    await checkToggles(true, false);
    await clickButton('Remove Claude Code', 'Remove');
    await page.waitForSelector(control('button', 'Restore Claude Code'), { visible: true });
    assert.equal(await page.$(enabled), null);
    assert.equal(await page.$(mcp), null);
    assert.equal(await page.$(start), null);
    await clickButton('Restore Claude Code');
    await checkForm({ ...presets[0], ...presetEdit });
    await checkToggles(true, false);
    await page.evaluate(() => window.__mountSettings({ widthPx: 700 }));
    await clickButton('Claude Code');
    await checkForm({ ...presets[0], ...presetEdit });
    await checkToggles(true, false);
    assert.deepEqual(await page.evaluate(() => window.__simHost.recordedUpdates), [
      { kind: 'addCommand', name: 'Bot', ...added },
      { kind: 'updateCommand', id: 'this-win-id', enabled: false },
      { kind: 'updateCommand', id: 'this-win-id', name: 'Local', ...edited },
      { kind: 'removeCommand', id: 'this-win-id' },
      { kind: 'setHarness', id: 'claude', patch: presetEdit },
      { kind: 'setHarness', id: 'claude', patch: { connectMcp: false } },
      { kind: 'setHarness', id: 'claude', patch: { enabled: false } },
      { kind: 'setHarness', id: 'claude', patch: { enabled: true } },
      { kind: 'setHarness', id: 'claude', patch: { removed: true, enabled: false } },
      { kind: 'setHarness', id: 'claude', patch: { removed: false, enabled: true } },
    ]);

    // A slow save must not take the next keystroke from another editor.
    await page.evaluate(() => {
      const adapters = window.__adapters;
      window.__simHost = {
        ask(question) {
          if (question === 'agentPreferences') {
            return Promise.resolve({ version: 1, seq: 1, epoch: 'epoch-1', preferences: { harnesses: {}, commands: [] }, adapters });
          }
          if (question === 'updateAgentPreferences') {
            return new Promise((resolve) => {
              window.__finishSlowSave = () =>
                resolve({
                  ok: true,
                  version: 2,
                  seq: 2,
                  epoch: 'epoch-1',
                  savedCommandId: 'slow-id',
                  preferences: {
                    harnesses: {},
                    commands: [{ id: 'slow-id', name: 'Slow', command: 'node slow.mjs', enabled: true }],
                  },
                  adapters,
                });
            });
          }
          return Promise.resolve(undefined);
        },
      };
      window.__mountSettings({ widthPx: 700 });
    });
    await addAgent();
    await page.keyboard.type('Slow');
    for (const label of ['Install Command', 'Install arguments', 'Start Command']) {
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), label);
    }
    await page.keyboard.type('node slow.mjs');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => typeof window.__finishSlowSave === 'function');
    await replace(search, 'agents');
    await page.focus('#external-input');
    await page.evaluate(() => window.__finishSlowSave());
    await page.waitForSelector(control('button', 'Slow'), { visible: true });
    await checkForm({ command: 'node slow.mjs' }, 'Slow');
    assert.equal(await page.$eval(search, input => input.value), 'agents');
    await page.keyboard.type('next');
    assert.equal(
      await page.evaluate(() => document.activeElement?.id ?? ''),
      'external-input',
      'a slow save must preserve external focus',
    );
    assert.equal(await page.$eval('#external-input', input => input.value), 'next');

    // In a narrow split the rail stacks above the form and each Arguments field below its label.
    await page.evaluate(() => {
      const adapters = window.__adapters;
      window.__simHost = {
        ask: (q) =>
          q === 'agentPreferences'
            ? Promise.resolve({ version: 1, seq: 1, epoch: 'epoch-1', preferences: { harnesses: {}, commands: [] }, adapters })
            : Promise.resolve(undefined),
      };
      window.__mountSettings({ widthPx: 220 });
    });
    await clickButton('Claude Code');
    await checkForm(presets[0]);
    const narrowLayout = await page.evaluate(() => {
      const sections = document.querySelector('#settings-frame [class*="sections"]');
      const inputs = document.querySelectorAll('#settings-frame textarea[aria-label$=" arguments"]');
      return {
        paddingLeft: sections ? getComputedStyle(sections).paddingLeft : '',
        railAbove: document.querySelector('#settings-frame nav').getBoundingClientRect().bottom <=
          document.getElementById('agent-name').getBoundingClientRect().top,
        stacked: [...inputs].map(input =>
          input.getBoundingClientRect().top >= input.closest('label').querySelector('span').getBoundingClientRect().bottom),
        text: document.getElementById('settings-frame')?.textContent ?? '',
      };
    });
    assert.equal(narrowLayout.paddingLeft, '12px');
    assert.equal(narrowLayout.railAbove, true);
    assert.deepEqual(narrowLayout.stacked, [true, true], 'both Arguments inputs must stack below their labels at 220px');
    assert.doesNotMatch(narrowLayout.text, /Resume on startup|Automatic checkpoints|Interval/);
    assert.deepEqual(await page.evaluate(() => window.__unexpectedCalls), [], 'Unexpected Settings host calls');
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
