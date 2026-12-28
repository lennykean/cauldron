// What a login shell adds for programs that no shell starts, with the real shells of images in a real Docker.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CauldronClient, DockerClient, WebSocketConnection } from '@cauldron/api-client';
import { DockerConnection, startProxy } from '@cauldron/dev-proxy';
import { cleanUp, prefix, pullTestImage, TEST_IMAGE } from '@cauldron/test-support';
import { askLoginShell, joinPaths, type LoginOrder } from '../login.ts';
import { textOf } from '../src/programs.ts';

const PATH = '/opt/own/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

let docker: DockerClient;
let cauldron: CauldronClient;
let container: string;
let close: () => Promise<void>;

before(async () => {
  await pullTestImage();
  const proxy = await startProxy({ docker: new DockerConnection() });
  const connection = new WebSocketConnection(proxy.address, proxy.token);
  docker = new DockerClient(connection);
  cauldron = new CauldronClient(connection);
  container = (await docker.containers.create({ name: `${prefix}login`, Image: TEST_IMAGE, Cmd: ['sleep', '600'] })).Id;
  close = async () => {
    await docker.containers.remove(container, { force: true, volumes: true }).catch(() => {});
    await proxy.close();
    await cleanUp();
  };
  await docker.containers.start(container);
});
after(() => close?.());

/** Each test has a home folder of its own, with this in `.profile`. */
async function ask(home: string, profile: string, { shell = '/bin/sh', probe = 'loginInteractiveShell', patience }: { shell?: string; probe?: LoginOrder['probe']; patience?: number } = {}) {
  const written = await textOf(docker, cauldron, { container, command: ['sh', '-c', 'mkdir -p "$HOME" && printf %s "$TEXT" > "$HOME/.profile"'], env: { HOME: home, TEXT: profile } });
  assert.notEqual(written, undefined);
  return askLoginShell(docker, cauldron, { container, shell, probe, env: { HOME: home, PATH, COLOR: 'red' } }, patience);
}

test('what the start files set is there, whatever else they print or name', async () => {
  const found = await ask('/tmp/one', 'export PATH="$HOME/.local/bin:$PATH" TWO="a\nb=c" COLOR=blue\nalias cat=false\necho Welcome\nIN_SHELL=1\n');
  assert.ok(found.PATH!.split(':').includes('/tmp/one/.local/bin'), found.PATH);
  assert.deepEqual([found.TWO, found.COLOR, found.IN_SHELL], ['a\nb=c', 'blue', undefined]);
  for (const own of ['HOME', 'PWD', 'SHLVL', 'VSCODE_RESOLVING_ENVIRONMENT']) assert.equal(found[own], undefined, own);
});

test('people can leave out what waits for a key, as for VS Code', async () => {
  assert.equal((await ask('/tmp/two', '[ -n "$VSCODE_RESOLVING_ENVIRONMENT" ] || sleep 100\nexport IS=there\n')).IS, 'there');
});

test('devcontainer.json can say which start files count', async () => {
  const text = 'export IS=there FLAGS="$-"\n';
  assert.match((await ask('/tmp/six', text)).FLAGS!, /i/);
  const login = await ask('/tmp/six', text, { probe: 'loginShell' });
  assert.equal(login.IS, 'there');
  assert.doesNotMatch(login.FLAGS!, /i/);
  assert.equal((await ask('/tmp/six', text, { probe: 'interactiveShell' })).IS, undefined);
});

test('a shell that does not answer is not waited for', async () => {
  await assert.rejects(ask('/tmp/three', 'sleep 100\n', { patience: 1000 }), /^Error: \/bin\/sh was not ready after 1 seconds\. Something in \/etc\/profile or ~\/\.profile may wait or ask\./);
  await assert.rejects(ask('/tmp/four', 'exit 3\n'), /^Error: \/bin\/sh ended before it could say its variables\. Something in/);
  await assert.rejects(ask('/tmp/five', '', { shell: '/bin/nothing' }), { code: 'ENOENT' });
});

test('both paths are joined in the order of the shell, and nothing of the container is lost', () => {
  assert.equal(joinPaths('/root/.cargo/bin:/usr/local/bin:/usr/bin:/bin', '/usr/local/go/bin:/usr/local/bin:/usr/bin:/opt/x:/bin'), '/usr/local/go/bin:/root/.cargo/bin:/usr/local/bin:/usr/bin:/opt/x:/bin');
  assert.equal(joinPaths('', '/usr/bin:/bin'), '/usr/bin:/bin');
});
