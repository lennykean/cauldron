// Captures light and dark screenshots of the merged editor with Container Tools into ../editor/screenshots/.

import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DockerClient, WebSocketConnection } from '@cauldron/api-client';
import { DockerConnection, startProxy } from '@cauldron/dev-proxy';
import { eventually, pullTestImage, TEST_IMAGE } from '@cauldron/test-support';
import { openExtension } from '@cauldron/test-support/browser';

const FOLDER = resolve(import.meta.dirname, '../../editor/screenshots');

const proxy = await startProxy({ docker: new DockerConnection() });
const docker = new DockerClient(new WebSocketConnection(proxy.address, proxy.token));
const createdContainers: string[] = [];
const createdVolumes: string[] = [];
const createdNetworks: string[] = [];

const run = async (name: string, options: Parameters<typeof docker.containers.create>[0]) => {
  const { Id } = await docker.containers.create({ name, ...options });
  createdContainers.push(Id);
  await docker.containers.start(Id);
  return Id;
};

await pullTestImage();
const session = await openExtension({ proxy: `${proxy.address}/#${proxy.token}` });
try {
  await mkdir(FOLDER, { recursive: true });

  const vol = await docker.volumes.create({ Name: 'cauldron-editor-data' });
  createdVolumes.push(vol.Name);
  const net = await docker.networks.create({ Name: 'cauldron-editor-net' });
  createdNetworks.push(net.Id);

  await run('cauldron-editor-migrate', { Image: TEST_IMAGE, Cmd: ['true'] });
  await run('cauldron-editor-worker', { Image: TEST_IMAGE, Cmd: ['sleep', '300'] });
  const web = await run('cauldron-editor-web', {
    Image: TEST_IMAGE,
    Cmd: [
      'sh',
      '-c',
      [
        'mkdir -p /app',
        `cat <<'EOF' > /app/server.js
// HTTP server running inside a Cauldron container
import http from 'node:http';

const port = Number(process.env.PORT ?? 8080);

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, path: req.url }));
});

server.listen(port, () => {
  console.log(\`Listening on :\${port}\`);
});
EOF`,
        'trap "exit 0" TERM; while true; do sleep 1; done',
      ].join('\n'),
    ],
    HostConfig: { NetworkMode: net.Id, Binds: [`${vol.Name}:/data`] },
  });

  const { panel } = session;
  await panel.waitForSelector('::-p-aria([name="Run"][role="button"])', { timeout: 10_000 });
  await (await panel.waitForSelector('::-p-aria([name="Open Editor"][role="button"])', { timeout: 5_000 }))!.click();

  const target = await session.browser.waitForTarget((t) => t.url().endsWith('/editor.html'), { timeout: 15_000 });
  const editor = (await target.asPage())!;
  await editor.setViewport({ width: 1400, height: 900, deviceScaleFactor: 2 });

  // Wait for workbench and Container Tools.
  await eventually('workbench and containers', async () => {
    const text = await editor.$$eval('.part.sidebar .monaco-list-row', (rows) => rows.map((r) => r.textContent ?? '').join('\n')).catch(() => '');
    return text.includes('cauldron-editor-web') && text.includes('cauldron-editor-migrate');
  }, 30_000);

  // Expand Volumes and Networks panes so all four views are visible in the sidebar.
  await editor.evaluate(() => {
    for (const header of document.querySelectorAll('.part.sidebar .pane-header')) {
      if (/Images|Volumes|Networks/i.test(header.textContent ?? '') && !header.classList.contains('expanded')) {
        (header as HTMLElement).click();
      }
    }
  });

  // Open a file from the running container.
  await editor.evaluate((id) => {
    return (globalThis as any).editor.commands.executeCommand('vscode.open', (globalThis as any).editor.URI.parse(`container://${id}/app/server.js`), { preview: false });
  }, web);
  await eventually('server.js open', async () => {
    const text = await editor.$$eval('.editor-group-container.active .view-lines', (els) => els.map((e) => e.textContent ?? '').join('\n')).catch(() => '');
    return text.includes('createServer');
  }, 20_000);

  // Open a terminal in the running container and run a quick command.
  await editor.evaluate((id) => (globalThis as any).editor.commands.executeCommand('cauldron.openTerminal', id), web);
  await eventually('terminal ready', () => editor.$('.terminal-wrapper.active .xterm-helper-textarea'), 20_000);
  await editor.click('.terminal-wrapper.active');
  await new Promise((r) => setTimeout(r, 700));
  await editor.keyboard.type('ls -la /app && uname -sr\r');
  await new Promise((r) => setTimeout(r, 800));

  // Clear hover state and capture Light Modern and Dark Modern screenshots.
  await editor.mouse.move(0, 0);
  for (const theme of ['light', 'dark'] as const) {
    await editor.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme }]);
    await eventually(`${theme} theme`, () => editor.$(theme === 'dark' ? '.monaco-workbench.vs-dark' : '.monaco-workbench.vs'), 10_000);
    await new Promise((r) => setTimeout(r, 500));
    const file = join(FOLDER, `editor-${theme}.png`);
    await editor.screenshot({ path: file });
    console.log(file);
  }
} finally {
  await session.close();
  for (const id of createdContainers) await docker.containers.remove(id, { force: true, volumes: true }).catch(() => {});
  for (const id of createdNetworks) await docker.networks.remove(id).catch(() => {});
  for (const name of createdVolumes) await docker.volumes.remove(name).catch(() => {});
  await proxy.close();
}
