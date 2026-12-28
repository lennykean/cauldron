// The built extension in Chrome, in its real side panel, with the proxy and the real Docker.

import assert from 'node:assert/strict';
import { after, before, test, type TestContext } from 'node:test';
import { ApiError, DockerClient, WebSocketConnection } from '@cauldron/api-client';
import { docker, eventually, inspectDirectly, prefix, preparePull, runDirectly, TEST_IMAGE } from '@cauldron/test-support';
import { alerts, alertWith, click, connect, COUNT, find, logs, openPortsOf, panel, proxy, readyToStop, relay, restartProxy, row, rowGone, rowWith, session, setUp, stoppedState, tearDown, type, viaRelay } from './setup.ts';
import { checkProgress, watchPull } from './pull.ts';

const registry = process.env.CAULDRON_MIRROR;
/** Has seven layers, but only 5 MB. Nothing else should use it. */
const PULL_IMAGE = (registry ? `${registry}/library/` : '') + 'nginx:1.27.5-alpine-slim';

const labels = { 'cauldron.dev': 'true' };

before(setUp);
after(tearDown);

test('with an old address of the proxy, the panel asks for the new one', async () => {
  const contexts = await panel.evaluate(async () => (await chrome.runtime.getContexts({})).map(({ contextType }) => contextType as string));
  assert.ok(contexts.includes('SIDE_PANEL'), 'this is the real side panel');
  await alertWith('The access token has expired');
  await type('Proxy address', proxy.address);
  await click('Connect');
  await alertWith('Paste the complete address, with the part after #.');
  await connect();
});

test('it lists containers with name, image, state and ports', async () => {
  // Read the request headers before closing the connection so the browser gets the whole reply.
  const reply = String.raw`while IFS= read -r line && [ "$line" != "$(printf '\r')" ]; do :; done; printf 'HTTP/1.0 200 OK\r\nContent-Type: text/html\r\n\r\n<h1>listed</h1>'`;
  const { Id } = await docker.containers.create({ name: `${prefix}listed`, Image: TEST_IMAGE, Cmd: ['nc', '-lk', '-p', '80', '-e', 'sh', '-c', reply], Labels: labels, HostConfig: { PortBindings: { '80/tcp': [{ HostIp: '127.0.0.1' }] } } });
  await docker.containers.start(Id);
  const exposed = await docker.containers.create({ name: `${prefix}exposed`, Image: TEST_IMAGE, Cmd: ['sleep', '100'], Labels: labels, ExposedPorts: { '53/udp': {} } });
  await docker.containers.start(exposed.Id);
  await runDirectly('failed', 'exit 3');

  assert.equal((await rowWith('listed', /^running$/)).Image, TEST_IMAGE);
  const port = (await docker.containers.inspect(Id)).NetworkSettings.Ports['80/tcp']![0]!.HostPort;
  assert.equal(await openPortsOf('listed'), `127.0.0.1:${port}->80/tcp`);
  const link = await find('link', `127.0.0.1:${port}->80/tcp`);
  const url = `http://localhost:${port}/`;
  assert.equal(await link.evaluate((link) => (link as HTMLAnchorElement).href), url);
  await link.click();
  const target = await session.browser.waitForTarget((target) => target.url() === url);
  const page = (await target.asPage())!;
  await page.waitForSelector('h1');
  assert.equal(await page.$eval('h1', (heading) => heading.textContent), 'listed');
  await page.close();
  assert.equal((await rowWith('exposed', /^running$/)).Ports, '53/udp');
  assert.equal((await rowWith('failed', /^exited \(3\)$/)).Ports, undefined);
});

/** A failed assertion must not leave the next pull with a container, its image or the form open. */
async function pullOptions(t: TestContext, suffix: string): Promise<void> {
  const { finished } = await preparePull(PULL_IMAGE);
  const name = prefix + suffix;
  t.after(async () => {
    if (await panel.$('details[open]')) await panel.click('summary');
    const missing = (error: unknown) => {
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    };
    const client = new DockerClient(new WebSocketConnection(proxy.address, proxy.token));
    const created = await client.containers.inspect(name).catch(missing);
    if (created) await docker.containers.remove(created.Id, { force: true });
    // The proxy only removes images it pulled itself.
    if (await docker.images.inspect(PULL_IMAGE).catch(missing)) await client.images.remove(PULL_IMAGE);
    await finished();
  });
  await panel.click('summary');
  await type('Container name', name);
}

test('it runs an image by name, and shows the progress of the pull', async (t) => {
  const messages = watchPull(t, viaRelay);
  await pullOptions(t, 'nginx');
  await panel.evaluate(() => {
    const seen: string[] = ((window as any).seen = []);
    new MutationObserver(() => {
      const text = document.querySelector('.pull')?.textContent;
      if (text && seen.at(-1) !== text) seen.push(text);
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await type('Ports', '80');
  await type('Environment variables', 'COLOR=dark red');
  await type('Image', PULL_IMAGE);
  await click('Run');

  await find('progressbar', `Pulling ${PULL_IMAGE}`);
  await eventually('nginx', async () => (await row('nginx'))?.State === 'running');
  const seen: string[] = await panel.evaluate(() => (window as any).seen);
  assert.equal((await docker.images.inspect(PULL_IMAGE)).RootFS?.Layers?.length, 7);
  checkProgress(PULL_IMAGE, messages(), seen);

  const [address] = /127\.0\.0\.1:\d+/.exec(await openPortsOf('nginx'))!;
  // The port is open a moment before nginx listens.
  await eventually('the page', async () => /Welcome to nginx/.test(await fetch(`http://${address}`).then((response) => response.text(), () => '')));
  assert.ok((await docker.containers.inspect(`${prefix}nginx`)).Config.Env!.includes('COLOR=dark red'));
  assert.equal(await (await find('textbox', 'Image')).evaluate((input) => (input as HTMLInputElement).value), '', 'the form is ready for the next image');
});

test('a pull can be cancelled', async (t) => {
  await pullOptions(t, 'cancelled');
  await type('Image', PULL_IMAGE);
  await click('Run');
  await click('Cancel');
  await find('button', 'Run');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(await panel.$('.pull'), null);
  assert.equal(await alerts(), '');
  assert.equal(await (await find('textbox', 'Image')).evaluate((input) => (input as HTMLInputElement).value), PULL_IMAGE, 'to try again');
  await assert.rejects(docker.images.inspect(PULL_IMAGE), { status: 404 });
  await assert.rejects(docker.containers.inspect(`${prefix}cancelled`), { status: 404 });
});

test('it says why an image cannot run', async () => {
  await type('Image', 'cauldron-ext-test.invalid/nothing');
  await click('Run');
  await alertWith('Cannot run cauldron-ext-test.invalid/nothing: ');
  await panel.click('summary');
  await type('Image', TEST_IMAGE);
  await type('Ports', 'web');
  await click('Run');
  await alertWith('"web" is not a port. Ports look like 8080:80');
  await type('Ports', '');
  await type('Command', 'no-such-program');
  await type('Container name', `${prefix}broken`);
  await click('Run');
  await alertWith('no-such-program');
  await rowWith('broken', /^created$/);
  await panel.click('summary');
});

test('logs appear while the program runs, and go on after a restart', async () => {
  const id = await runDirectly('counter', COUNT);
  await rowWith('counter', /^running$/);
  await click(`Logs of ${prefix}counter`);
  await eventually('some lines', async () => (await logs()).length > 5);
  const before = (await logs()).length;
  await eventually('more lines', async () => (await logs()).length > before + 5);
  const lines = await logs();
  assert.deepEqual(lines, lines.map((_, index) => `line ${index + 1}`), 'every line, once and in order');
  assert.ok(await panel.$eval('[role=log]', (log) => log.scrollHeight - log.scrollTop - log.clientHeight < 8), 'it shows the end');

  await docker.containers.restart(id);
  await eventually('lines of the second run', async () => (await logs()).filter((line) => line === 'line 3').length === 2);

  await eventually('enough lines to scroll', () => panel.$eval('[role=log]', (log) => log.scrollHeight > log.clientHeight + 200));
  await panel.$eval('[role=log]', (log) => (log.scrollTop = 20));
  const count = (await logs()).length;
  await eventually('more lines', async () => (await logs()).length > count + 3);
  assert.equal(await panel.$eval('[role=log]', (log) => log.scrollTop), 20);
});

test('switching to a silent container clears the previous output', async () => {
  await runDirectly('loud', 'echo first; sleep 100');
  await runDirectly('silent', 'sleep 100');
  await rowWith('loud', /^running$/);
  await rowWith('silent', /^running$/);
  await click(`Logs of ${prefix}loud`);
  await eventually('output from loud', async () => (await logs()).includes('first'));
  await click(`Logs of ${prefix}silent`);
  await find('log', `Logs of ${prefix}silent`);
  assert.deepEqual(await logs(), []);
  await click('Close Logs');
});

test('it stays usable while a container prints a lot', async () => {
  await runDirectly('chatty', 'yes "This line comes several hundred thousand times" | head -n 400000; echo the last line; sleep 100');
  await rowWith('chatty', /^running$/);
  // Gaps between animation frame callbacks approximate panel responsiveness.
  await panel.evaluate(() => {
    let last = performance.now();
    (window as any).longestPause = 0;
    const frame = (now: number) => {
      (window as any).longestPause = Math.max((window as any).longestPause, now - last);
      last = now;
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await click(`Logs of ${prefix}chatty`);
  await eventually('the last line', async () => (await logs()).at(-1) === 'the last line');
  assert.ok((await logs()).length <= 5000);
  const longest: number = await panel.evaluate(() => (window as any).longestPause);
  assert.ok(longest < 500, `the panel did not react for ${Math.round(longest)} ms`);
  await click('Close Logs');
});

test('a program that exits on its own keeps its exit code', async () => {
  const id = await runDirectly('done', 'exit 0');
  await rowWith('done', /^exited \(0\)$/);
  const { State } = await docker.containers.inspect(id);
  assert.equal(State.ExitCode, 0);
  assert.equal(State.EndedBy, undefined);
});

test('it stops, starts and removes a container', async () => {
  const { Id } = (await inspectDirectly(`${prefix}counter`))!;
  await click(`Stop ${prefix}counter`);
  await rowWith('counter', await stoppedState(Id));

  await click(`Start ${prefix}counter`);
  await rowWith('counter', /^running$/);
  assert.equal((await inspectDirectly(Id))!.State.Running, true);

  await click(`Remove ${prefix}counter`);
  await find('dialog', `Remove ${prefix}counter`);
  await click('Cancel');
  assert.ok(await inspectDirectly(Id), 'nothing happens without a confirmation');
  await click(`Remove ${prefix}counter`);
  await click('Remove');
  await rowGone('counter');
  assert.equal(await inspectDirectly(Id), undefined);
  assert.equal(await panel.$('[role=log]'), null, 'its logs are closed too');
});

test('a new start invalidates an open Remove confirmation', async () => {
  const name = `${prefix}restart`;
  const { Id } = await docker.containers.create({ name, Image: TEST_IMAGE, Cmd: ['sleep', '777'], Labels: labels });
  await rowWith('restart', /^created$/);
  await click(`Remove ${name}`);
  await find('dialog', `Remove ${name}`);
  await docker.containers.start(Id);
  await rowWith('restart', /^running$/);
  assert.equal(await panel.$('dialog[open]'), null);
  assert.ok((await inspectDirectly(Id))?.State.Running);

  await click(`Remove ${name}`);
  await find('dialog', `Remove ${name}`);
  await docker.containers.restart(Id);
  await eventually('the old confirmation to close', async () => !(await panel.$('dialog[open]')));
  assert.ok((await inspectDirectly(Id))?.State.Running);
});

test('Stop and Remove check terminal programs and unsaved editor files', async (t) => {
  const id = await runDirectly('work', COUNT);
  await rowWith('work', /^running$/);
  await readyToStop(id);
  const exec = await docker.exec.create(id, { Cmd: ['sleep', '777'], Tty: true, AttachStdout: true });
  await docker.exec.start(exec.Id, { tty: true });
  await eventually('sleep in the terminal', async () => (await docker.containers.top(id)).Processes.some((row) => row.includes('sleep 777')));

  // Stand in for an editor that cannot save on the first attempt.
  const editor = await panel.evaluateHandle(async (id) => {
    let saves = 0;
    const channel = new BroadcastChannel('cauldron-unsaved');
    channel.onmessage = ({ data }) => {
      if (data.container?.id !== id) return;
      if (data.container.save) saves++;
      channel.postMessage({ answers: data.asks, files: saves < 2 ? ['/note'] : [] });
    };
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    void navigator.locks.request('window in container ID ' + id, { mode: 'shared' }, () => {
      held.resolve();
      return release.promise;
    });
    await held.promise;
    return () => { channel.close(); release.resolve(); };
  }, id);
  t.after(async () => {
    await editor.evaluate((close) => close());
    await editor.dispose();
  });
  for (const verb of ['Stop', 'Remove']) {
    const title = `${verb} ${prefix}work`;
    await click(title);
    const dialog = await find('dialog', title);
    const text = await dialog.evaluate((element) => element.innerText);
    assert.match(text, /sleep 777/);
    assert.match(text, /Unsaved.*note/);
    if (verb === 'Remove') assert.match(text, /Files outside mounts will be lost/);
    assert.equal(await panel.evaluate(() => document.activeElement?.textContent), 'Cancel');
    await panel.keyboard.press('Escape');
    assert.ok((await inspectDirectly(id))?.State.Running);
  }
  await click(`Stop ${prefix}work`);
  await click('Save and Stop');
  await alertWith('Save failed.');
  assert.ok((await inspectDirectly(id))?.State.Running);
  await click('Save and Stop');
  await rowWith('work', await stoppedState(id));
  assert.equal(await alerts(), '');
});

test('it follows changes that are made elsewhere', async () => {
  await panel.evaluate(() => ((window as any).isSamePage = true));
  const id = await runDirectly('elsewhere', COUNT);
  await rowWith('elsewhere', /^running$/);
  await readyToStop(id);
  await docker.containers.stop(id);
  await rowWith('elsewhere', await stoppedState(id));
  await docker.containers.start(id);
  await rowWith('elsewhere', /^running$/);
  await docker.containers.remove(id, { force: true });
  await rowGone('elsewhere');

  const names = Array.from({ length: 8 }, (_, index) => `many-${index}`);
  const ids = await Promise.all(names.map((name) => runDirectly(name, COUNT)));
  await Promise.all(names.map((name) => rowWith(name, /^running$/)));
  await Promise.all(ids.map((id) => docker.containers.remove(id, { force: true })));
  await Promise.all(names.map(rowGone));
  assert.equal(await panel.evaluate(() => (window as any).isSamePage), true, 'without loading the page again');
});

test('it says when Docker is not running, and comes back on its own', async () => {
  await relay.stop();
  await alertWith('Docker is not running Cannot connect to the Docker daemon at');
  assert.equal(await row('listed'), undefined, 'it does not show a list that may be wrong');

  await runDirectly('meanwhile', COUNT);
  await relay.start();
  await rowWith('meanwhile', /^running$/);
  await rowWith('listed', /^running$/);
  assert.equal(await alerts(), '');
});

test('it says when the proxy is not running, or when the access token is old', async () => {
  await proxy.close();
  await alertWith(`The proxy is not running Cannot connect to ${proxy.address}. Run "npm run proxy"`);
  await restartProxy();
  await alertWith('The access token has expired');
  await connect();
  await rowWith('listed', /^running$/);
  assert.equal(await alerts(), '');
});

test('it opens the editor, and has a place for cauldron-bridge', async () => {
  const bridge = await find('switch', 'cauldron-bridge');
  assert.deepEqual(await bridge.evaluate((element) => [(element as HTMLButtonElement).disabled, element.ariaChecked]), [true, 'false']);
  assert.equal(await panel.$eval('#bridge-text', (text) => text.textContent), 'Not available');

  const editors = async () => (await session.browser.pages()).filter((page) => page.url().endsWith('/editor.html'));
  await click('Open Editor');
  const [editor] = await eventually('the editor', async () => (await editors()).length > 0 && editors());
  await eventually('the workbench', () => editor!.$('.monaco-workbench'));
  await click('Open Editor');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await editors()).length, 1, 'the second time, it goes to the same tab');
});
