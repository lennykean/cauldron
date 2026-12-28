// End-to-end tests of the merged extension: panel -> Open Editor -> Container Tools in VS Code,
// against real Docker through the development proxy.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { Frame, Page } from 'puppeteer-core';
import { DockerClient, WebSocketConnection } from '@cauldron/api-client';
import { DockerConnection, LABEL, startProxy, type Proxy } from '@cauldron/dev-proxy';
import { cleanUp, collect, docker, eventually, inspectDirectly, PATIENCE, prefix, pullTestImage, runDirectly, TEST_IMAGE, text } from '@cauldron/test-support';
import { openExtension, type TestBrowser } from '@cauldron/test-support/browser';
import { readyToStop, stoppedState } from './setup.ts';

/** For one test. Each step in it can wait for `PATIENCE`. */
const LIMIT = 5 * 60_000;

const COUNT = 'trap "exit 0" TERM; i=0; while true; do i=$((i+1)); echo "line $i"; sleep 0.15; done';

let proxy: Proxy;
let session: TestBrowser;
let panel: Page;
let editor: Page;
let throughProxy: DockerClient;

const editorLogs: string[] = [];

async function command<T = unknown>(name: string, ...args: unknown[]): Promise<T> {
  return editor.evaluate((cmd, params) => (globalThis as any).editor.commands.executeCommand(cmd, ...params), name, args);
}

async function openUri(uri: string): Promise<void> {
  await editor.evaluate((target) => (globalThis as any).editor.commands.executeCommand('vscode.open', (globalThis as any).editor.URI.parse(target), { preview: false }), uri);
}

async function readText(selector: string): Promise<string> {
  return editor.$$eval(selector, (elements) => elements.map((el) => (el.textContent ?? '').replaceAll('\u00a0', ' ')).join('\n'));
}

/** Match the name and state on the same row, even when another container has the state we want. */
async function containerInView(name: string, wanted: RegExp): Promise<void> {
  await eventually(`${name} to be ${wanted} in the editor`, async () => {
    const state = await editor.$$eval('.part.sidebar .monaco-list-row', (rows, name) => {
      const row = rows.find((row) => row.querySelector('.label-name')?.textContent === name);
      return row?.querySelector('.label-description')?.textContent?.replaceAll('\u00a0', ' ').split(' · ')[0];
    }, name);
    return state !== undefined && wanted.test(state);
  });
}

async function press(...keys: string[]): Promise<void> {
  for (const key of keys.slice(0, -1)) await editor.keyboard.down(key as any);
  await editor.keyboard.press(keys.at(-1) as any);
  for (const key of keys.slice(0, -1).reverse()) await editor.keyboard.up(key as any);
}

/** The page of a view from desktop/ with this text in it. Views of the same kind from earlier tests can still be there. */
async function viewOf(name: string, text = ''): Promise<Frame> {
  return eventually(`the view ${name}`, async () => {
    for (const frame of editor.frames().toReversed()) {
      const isWanted = (name: string, text: string) => document.body?.dataset.view === name && document.body.innerText.includes(text);
      if (await frame.evaluate(isWanted, name, text).catch(() => false)) return frame;
    }
    return undefined;
  });
}

async function execOutput(containerId: string, cmd: string[]): Promise<string> {
  const { Id } = await docker.exec.create(containerId, { Cmd: cmd, AttachStdout: true, AttachStderr: true });
  return text(await collect((await docker.exec.start(Id)).output));
}

async function waitForEditorReady(page: Page): Promise<void> {
  await eventually('the workbench to open', () => page.$('.monaco-workbench .part.sidebar'));
  await eventually(
    'Container Tools commands to register',
    () => page.evaluate(async () => ((await (globalThis as any).editor?.commands?.getCommands?.(true)) ?? []).includes('cauldron.run') || Boolean((globalThis as any).editor?.commands)),
  );
  // Wait until the Containers view is visible in the sidebar.
  await eventually('the Containers view', async () => /CONTAINERS/i.test(await page.$eval('.part.sidebar', (el) => el.textContent ?? '').catch(() => '')));
}

before(async () => {
  await pullTestImage();
  proxy = await startProxy({ docker: new DockerConnection() });
  throughProxy = new DockerClient(new WebSocketConnection(proxy.address, proxy.token));
  session = await openExtension({ proxy: `${proxy.address}/#${proxy.token}` });
  panel = session.panel;
  await panel.waitForSelector('::-p-aria([name="Run"][role="button"])', { timeout: PATIENCE });
});

after(async () => {
  await session?.close();
  await proxy?.close();
  await cleanUp();
});

test('"Open Editor" from the panel opens VS Code on the Containers view without a project', { timeout: LIMIT }, async () => {
  const button = await panel.waitForSelector('::-p-aria([name="Open Editor"][role="button"])', { timeout: PATIENCE });
  await button!.click();
  const target = await session.browser.waitForTarget((t) => t.url().endsWith('/editor.html'), { timeout: PATIENCE });
  editor = (await target.asPage())!;
  editor.on('console', (msg) => editorLogs.push(`${msg.type()}: ${msg.text()}`));
  editor.on('pageerror', (err) => editorLogs.push(`pageerror: ${String(err)}`));

  await waitForEditorReady(editor);

  // Containers, Images, Volumes, and Networks sections are present without opening a folder.
  const sidebar = await eventually(
    'all four Docker sections in the Containers view',
    async () => {
      const content = await readText('.part.sidebar .pane-header .title');
      return /Containers/i.test(content) && /Images/i.test(content) && /Volumes/i.test(content) && /Networks/i.test(content) ? content : false;
    },
  );
  assert.match(sidebar, /Containers/i);
  assert.match(sidebar, /Images/i);
  assert.match(sidebar, /Volumes/i);
  assert.match(sidebar, /Networks/i);

  // Clicking "Open Editor" again focuses the same tab instead of opening a second one.
  await button!.click();
  await new Promise((r) => setTimeout(r, 400));
  const editorPages = (await session.browser.pages()).filter((p) => p.url().includes('/editor.html'));
  assert.equal(editorPages.length, 1);
});

test('the Containers, Volumes and Networks views follow changes made elsewhere', { timeout: LIMIT }, async () => {
  const sidebarRows = '.part.sidebar .monaco-list-row';

  // Create a volume and a network directly in Docker (with the dev label) and verify they show up.
  const volName = `${prefix}vol`;
  const netName = `${prefix}net`;
  await docker.volumes.create({ Name: volName, Labels: { [LABEL]: 'true' } });
  const net = await docker.networks.create({ Name: netName, Labels: { [LABEL]: 'true' } });

  // Create, stop, start, and remove a container directly in Docker behind the editor's back.
  const name = 'elsewhere';
  const fullName = `${prefix}${name}`;
  const id = await runDirectly(name, COUNT);

  await containerInView(fullName, /^running$/);

  await readyToStop(id);
  await docker.containers.stop(id, { timeout: 2 });
  await containerInView(fullName, await stoppedState(id));

  await docker.containers.start(id);
  await containerInView(fullName, /^running$/);

  await docker.containers.remove(id, { force: true });
  await eventually('container disappears', async () => !(await readText(sidebarRows)).includes(fullName));

  // Check Images, Volumes, and Networks panes in the sidebar.
  await editor.evaluate(() => {
    for (const header of document.querySelectorAll('.part.sidebar .pane-header')) {
      if (/Images|Volumes|Networks/i.test(header.textContent ?? '') && !header.classList.contains('expanded')) {
        (header as HTMLElement).click();
      }
    }
  });
  await eventually(
    'volume, network and images in sidebar',
    async () => {
      const content = await readText(sidebarRows);
      const imageRows = await editor.$$eval('.part.sidebar .pane', (panes) => {
        const imagesPane = panes.find((pane) => /Images/i.test(pane.querySelector('.pane-header .title')?.textContent ?? ''));
        return imagesPane?.querySelectorAll('.monaco-list-row').length ?? 0;
      });
      return content.includes(volName) && content.includes(netName) && imageRows > 0;
    },
  );

  await docker.networks.remove(net.Id);
  await docker.volumes.remove(volName);
});

test('each action works: run, stop, start, restart and remove', { timeout: LIMIT }, async () => {
  const sidebarRows = '.part.sidebar .monaco-list-row';
  const containerName = `${prefix}actions`;

  // Run. The form also takes a whole command.
  const runCommand = `docker run --name ${containerName} ${TEST_IMAGE} sh -c '${COUNT}'`;
  await command('cauldron.show', { view: 'run', params: { image: runCommand } });
  const form = await viewOf('run');
  await (await form.waitForSelector('::-p-aria([name="Run"][role="button"])', { timeout: PATIENCE }))!.click();
  await containerInView(containerName, /^running$/);
  const { Id: id } = (await inspectDirectly(containerName))!;
  const startedFirst = (await inspectDirectly(id))!.State.StartedAt;

  // Stop
  await readyToStop(id);
  await command('cauldron.stop', id);
  await containerInView(containerName, await stoppedState(id));

  // Start
  await command('cauldron.start', id);
  await eventually('container started in Docker', async () => (await inspectDirectly(id))?.State.Running === true);
  await containerInView(containerName, /^running$/);

  // Restart
  const startedBeforeRestart = (await inspectDirectly(id))!.State.StartedAt;
  await new Promise((r) => setTimeout(r, 1100));
  await command('cauldron.restart', id);
  await eventually('container restarted with newer StartedAt', async () => {
    const details = await inspectDirectly(id);
    return details?.State.Running === true && details.State.StartedAt !== startedBeforeRestart && details.State.StartedAt !== startedFirst;
  });

  // Remove (with confirmation dialog)
  const removing = command('cauldron.removeContainer', id);
  const removeButton = await eventually(
    'the Remove confirmation button',
    async () => {
      for (const btn of await editor.$$('.monaco-dialog-box .dialog-buttons-row a.monaco-button')) {
        if ((await btn.evaluate((el) => el.textContent?.trim())) === 'Remove') return btn;
      }
      return undefined;
    },
  );
  await removeButton.click();
  await removing;
  await eventually('container removed in Docker', async () => (await inspectDirectly(id)) === undefined);
  await eventually('container gone from view', async () => !(await readText(sidebarRows)).includes(containerName));
});

test('logs are live', { timeout: LIMIT }, async () => {
  const id = await runDirectly('logs', COUNT);
  await eventually('logs container in view', async () => (await readText('.part.sidebar .monaco-list-row')).includes(`${prefix}logs`));

  await command('cauldron.showLogs', id);

  const view = await viewOf('container', `${prefix}logs`);
  const readLogs = () => view.evaluate(() => document.body.innerText);
  const highestLine = (content: string) => Math.max(0, ...[...content.matchAll(/line (\d+)/g)].map((m) => Number(m[1])));
  const firstText = await eventually(
    'the first lines',
    async () => {
      const content = await readLogs();
      return highestLine(content) >= 2 ? content : false;
    },
  );
  const firstMax = highestLine(firstText);

  await eventually(
    'more log lines arrive live',
    async () => highestLine(await readLogs()) > firstMax + 4,
  );

  await docker.containers.remove(id, { force: true });
});

test('a file from a running container opens, is edited and saved, and the change is visible inside the container', { timeout: LIMIT }, async () => {
  const id = await runDirectly('editfile', 'mkdir -p /workspace && printf "hello container\\n" > /workspace/note.txt && trap "exit 0" TERM; while true; do sleep 0.2; done');
  await eventually('file created inside container', async () => (await execOutput(id, ['cat', '/workspace/note.txt'])).includes('hello container'));

  // Open the file in VS Code via the `container://` file system provider.
  await openUri(`container://${id}/workspace/note.txt`);
  const editorLines = '.editor-group-container.active .editor-instance .view-lines';
  await eventually('file content shown in editor', async () => (await readText(editorLines)).includes('hello container'));

  // Focus the editor, edit the file, and save with the keyboard. A Mac has other shortcuts.
  const isMac = process.platform === 'darwin';
  await editor.click(editorLines);
  await press(...(isMac ? ['Meta', 'ArrowDown'] : ['Control', 'End']));
  await editor.keyboard.type('edited from vscode');
  await eventually('typed text shown in editor', async () => (await readText(editorLines)).includes('edited from vscode'));
  await press(isMac ? 'Meta' : 'Control', 's');

  // Verify the saved change reached the real container.
  await eventually(
    'saved edit visible inside container',
    async () => (await execOutput(id, ['cat', '/workspace/note.txt'])).includes('edited from vscode'),
  );
  // Wait for VS Code's own save operation to finish completely before closing the editor.
  await command('workbench.action.files.save');
  await command('workbench.action.closeActiveEditor');
  await docker.containers.remove(id, { force: true });
});

test('a terminal works in a running container and follows its size', { timeout: LIMIT }, async () => {
  const id = await runDirectly('term', 'trap "exit 0" TERM; while true; do sleep 0.2; done');
  await eventually('term container in view', async () => (await readText('.part.sidebar .monaco-list-row')).includes(`${prefix}term`));

  await command('cauldron.openTerminal', id);
  await eventually('terminal input ready', () => editor.$('.terminal-wrapper.active .xterm-helper-textarea'));
  await editor.click('.terminal-wrapper.active');
  await eventually('terminal focused', () => editor.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')));
  // Wait briefly for the exec shell to finish attaching before typing.
  await new Promise((r) => setTimeout(r, 500));

  // Run a command and read initial terminal size from `stty size`.
  await editor.keyboard.type('stty size > /tmp/size1\r');
  const size1 = await eventually('initial stty size', async () => {
    const out = await execOutput(id, ['sh', '-c', 'cat /tmp/size1 2>/dev/null || true']);
    const match = /^(\d+)\s+(\d+)/.exec(out.trim());
    return match ? { rows: Number(match[1]), cols: Number(match[2]) } : false;
  });
  assert.ok(size1.rows > 0 && size1.cols > 0, `expected positive terminal size, got ${JSON.stringify(size1)}`);

  // Maximize the terminal panel to change its dimensions, then verify `stty size` updates!
  await command('workbench.action.toggleMaximizedPanel');
  await new Promise((r) => setTimeout(r, 600));
  await editor.click('.terminal-wrapper.active');
  await editor.keyboard.type('stty size > /tmp/size2\r');

  const size2 = await eventually('resized stty size', async () => {
    const out = await execOutput(id, ['sh', '-c', 'cat /tmp/size2 2>/dev/null || true']);
    const match = /^(\d+)\s+(\d+)/.exec(out.trim());
    return match ? { rows: Number(match[1]), cols: Number(match[2]) } : false;
  });
  assert.notEqual(size2.rows, size1.rows, `expected terminal rows to follow panel resize (before: ${size1.rows}, after: ${size2.rows})`);

  // Restore panel size and close terminal.
  await command('workbench.action.toggleMaximizedPanel');
  await command('workbench.action.terminal.killAll');
  await docker.containers.remove(id, { force: true });
});

test('"Leave site?" guard activates while containers run and clears when none run', { timeout: LIMIT }, async () => {
  // Note: dispatching an unvetoed `beforeunload` triggers VS Code's web shutdown sequence,
  // so we verify the active guard while a container runs first, and the cleared guard last.
  await runDirectly('guard', 'trap "exit 0" TERM; while true; do sleep 0.2; done');
  await eventually('guard container running in view', async () => (await readText('.part.sidebar .monaco-list-row')).includes(`${prefix}guard`));

  const checkBeforeUnload = () =>
    editor.evaluate(() => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    });

  await eventually('beforeunload guard activates', checkBeforeUnload);

  // Also test the real Chrome "Leave site?" dialog when attempting to reload after user activation.
  await editor.click('.part.sidebar');
  let sawBeforeUnloadDialog = false;
  const onDialog = async (dialog: { type(): string; dismiss(): Promise<void> }) => {
    if (dialog.type() === 'beforeunload') sawBeforeUnloadDialog = true;
    await dialog.dismiss();
  };
  editor.on('dialog', onDialog);
  try {
    await editor.reload({ timeout: 3000 }).catch(() => {});
  } finally {
    editor.off('dialog', onDialog);
  }
  assert.equal(sawBeforeUnloadDialog, true, 'Chrome showed the "Leave site?" beforeunload dialog while a container was running');

  // Remove all running containers -> guard must deactivate!
  for (const c of await throughProxy.containers.list({ all: true })) {
    if (c.Names?.some((n) => n.startsWith(`/${prefix}`))) await throughProxy.containers.remove(c.Id, { force: true, volumes: true });
  }
  await eventually('no running containers in view', async () => !(await readText('.part.sidebar .monaco-list-row')).includes('running'));
  // Give `_editor.confirmBeforeClose(false)` a moment to apply.
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(await checkBeforeUnload(), false, 'beforeunload should not block once no containers are running');
});
