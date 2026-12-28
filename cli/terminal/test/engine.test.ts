// Opens the terminal with the real engine, which finds the image next to the machine. This needs
// what tools/build.sh builds.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Cauldron } from '../../../core/web/cauldron.ts';
import { DockerClient, MessageConnection, messagePortChannel } from '../../../extension/api-client/src/index.ts';
import { NAME } from '../build.ts';
import { Screen } from './screen.ts';

async function openEngine(t: TestContext): Promise<DockerClient> {
  const folder = await mkdtemp(join(tmpdir(), 'cauldron-terminal-'));
  const cauldron = Cauldron.open({ folder, parts: 'machine' });
  t.after(async () => {
    cauldron.stop();
    await rm(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });
  await cauldron.ready;
  return new DockerClient(new MessageConnection(messagePortChannel((await cauldron.connect()).port)));
}

test('the command talks to the engine', async (t) => {
  const docker = await openEngine(t);
  await using screen = await Screen.inEngine(docker, NAME);
  await screen.prompt();
  assert.match((await screen.run("cauldron ps --format '{{.Image}} {{.Command}}'")).join('\n'), /^cauldron\/terminal(:latest)? "\/bin\/sh -l"$/);
  assert.ok((await screen.run('docker images --format "{{.Repository}}:{{.Tag}}"')).includes(NAME));
  assert.deepEqual(await screen.run('docker run --rm cauldron/terminal echo from another'), ['from another']);
  assert.deepEqual(await screen.run("docker run --rm cauldron/terminal sh -c 'exit 3'", 'cauldron ~ 3 # '), []);
});

test('the Tab key asks the command', async (t) => {
  const docker = await openEngine(t);
  await using screen = await Screen.inEngine(docker, NAME);
  await screen.prompt();
  screen.type('docker run --rm cauldron/te\t');
  await screen.prompt(`cauldron ~ # docker run --rm ${NAME} `);
  screen.type('\x15docker netw\t');
  await screen.prompt('cauldron ~ # docker network ');
});

test('`docker compose` finds files in the home folder', async (t) => {
  const docker = await openEngine(t);
  await using screen = await Screen.inEngine(docker, NAME);
  await screen.prompt();
  const prompt = 'cauldron ~/site # ';
  await screen.run('mkdir site; cd site', prompt);
  await screen.run(`echo 'services: {web: {image: ${NAME}, command: echo ready}}' > compose.yaml`, prompt);
  assert.deepEqual(await screen.run('docker compose up > output 2>&1; grep ready output', prompt), ['web-1  | ready']);
  assert.deepEqual(await screen.run('docker compose ps -a --format "{{.Name}} {{.ExitCode}}"', prompt), ['site-web-1 0']);
});
