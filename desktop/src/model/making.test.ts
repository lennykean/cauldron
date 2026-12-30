import type { ContainerSummary, Environment, EnvironmentContainer } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrange, statusOfItem, statusOfProject, type Project } from './items.ts';
import { damagedVolume, doingOf, failureOf, hasDamagedFiles, missingImage, needsRegistryRoute, partsOf, stateOfProject, takenPort, whyTaken } from './making.ts';

const row = (more: Partial<EnvironmentContainer>): EnvironmentContainer => ({ name: 'web', service: 'web', isEnvironment: false, image: null, dockerfile: null, unusedDockerfile: null, container: null, state: 'working', text: '', since: 0, ...more });
const built = (more: Partial<EnvironmentContainer>) => row({ dockerfile: 'web/Dockerfile', ...more });
const problem = (text: string, output: string[] = []) => ({ text, output, range: null, missing: null });

test('recognizes missing registry routes across engine versions, including a service prefix', () => {
  assert.ok(needsRegistryRoute('web: External registries require the Cauldron extension or local server.'));
  assert.ok(needsRegistryRoute('This site can’t download images by itself. Turn on the bridge or use the Cauldron extension.'));
  assert.ok(!needsRegistryRoute('Registry unavailable'));
  assert.ok(!needsRegistryRoute());
});

test('layers are as wide as they are large, and the steps of a build are all equal', () => {
  const layers = row({ parts: [{ state: 'done', current: 30, total: 30 }, { state: 'working', current: 5, total: 10 }, { state: 'waiting', total: 20 }] });
  assert.deepEqual(partsOf(layers), [{ size: 30, done: 1 }, { size: 10, done: 0.5 }, { size: 20, done: 0 }]);
  // The first step downloads an image, and only this one knows how much there is to do.
  const steps = built({ parts: [{ state: 'working', current: 40, total: 80 }, { state: 'waiting' }] });
  assert.deepEqual(partsOf(steps), [{ size: 1, done: 0.5, kind: 'now' }, { size: 1, done: 0 }]);
  assert.deepEqual(partsOf(built({ state: 'failed', parts: [{ state: 'cached' }, { state: 'working' }] })), [{ size: 1, done: 1, kind: 'cached' }, { size: 1, done: 1, kind: 'bad' }]);
});

test('says what happens, without what stands in the row already', () => {
  assert.equal(doingOf(row({ image: 'postgres:17', text: 'downloading postgres:17', current: 81e6, total: 97e6 })), 'downloading, 81 of 97 MB');
  assert.equal(doingOf(built({ text: 'step 1 of 5: downloading node:24-slim', current: 81e6, total: 97e6 })), 'step 1 of 5: downloading node:24-slim');
  assert.equal(doingOf(row({ image: 'postgres:17', text: 'downloading postgres:17', current: 97e6, total: 97e6 })), 'unpacking');
  assert.equal(doingOf(row({ state: 'stopped', text: 'not started' })), 'created');
});

test('a short reason stands in the row, and a long one below it', () => {
  const failed = (text: string, more: Partial<EnvironmentContainer> = {}, output: string[] = []) => failureOf(row({ state: 'failed', text, problem: problem(text, output), ...more }));
  assert.deepEqual(failed('ended with code 1', { container: 'x' }), { words: 'ended with code 1', reason: undefined });
  assert.deepEqual(failed('There is no image postgres:177.'), { words: 'no image', reason: 'There is no image postgres:177.' });
  const network = 'This step could not reach nodejs.org.\nTurn on cauldron-bridge to allow it.';
  assert.deepEqual(failed(network, { dockerfile: 'Dockerfile' }), { words: 'build failed', reason: network });
  assert.deepEqual(failed(network, { dockerfile: 'Dockerfile', parts: [{ state: 'done' }, { state: 'working' }, { state: 'waiting' }] }).words, 'step 2 of 3 failed');
  // The last lines say more than a code.
  const command = 'process "/bin/sh -c npm ci" did not complete successfully: exit code: 1';
  assert.deepEqual(failed(command, { dockerfile: 'Dockerfile' }, ['npm error']), { words: 'build failed', reason: undefined });
  assert.equal(failed(command, { dockerfile: 'Dockerfile' }).reason, command);
  // A short step label from the engine stays intact even when the command makes it longer than 34 chars.
  assert.deepEqual(
    failureOf(row({ state: 'failed', dockerfile: 'Dockerfile', text: 'step 4 of 5 failed: pip install -r requirements.txt', problem: problem(command, ['ERROR: no matching distribution']) })),
    { words: 'step 4 of 5 failed: pip install -r requirements.txt', reason: undefined },
  );
  assert.deepEqual(
    failureOf(row({ state: 'failed', dockerfile: 'Dockerfile', text: 'step 4 of 5 failed: pip install -r requirements.txt', problem: problem(network) })),
    { words: 'step 4 of 5 failed: pip install -r requirements.txt', reason: network },
  );
});

test('Run can remove a failed container even when the image is here', () => {
  const failed = (text: string) => row({ state: 'failed', service: null, image: 'alpine:3.20.5', text, problem: problem(text) });
  const conflict = 'Duplicate Home mount at /root/.alpha.';
  assert.deepEqual(failureOf(failed(conflict)), { words: 'failed to start', reason: conflict });
  assert.equal(doingOf(failed('The requested limit is smaller than the minimum.')), 'failed to start');
  assert.equal(doingOf(failed('No such image: registry.test/library/alpine:3.20.5')), 'no image');
  assert.equal(doingOf(failed('manifest for alpine:3.20.5 not found: manifest unknown')), 'image not found');
});

test('says whether files are still on their way, or will not come any more', () => {
  const from = { name: 'shop', volume: null, container: null, source: { git: 'https://git.test/shop' } };
  const state = (ended: number | null | undefined, plan?: EnvironmentContainer) => {
    const environment = { ...from, operation: ended === undefined ? null : { command: 'create', ended } } as unknown as Environment;
    return stateOfProject({ name: 'shop', environment, items: plan ? [{ id: 'web', name: 'web', project: 'shop', plan }] : [] }, new Map(), 0).text;
  };
  assert.equal(state(null), 'getting files');
  assert.equal(state(undefined), 'interrupted, no files');
  // One from an image has no files of its own.
  assert.match(state(null, row({ text: 'downloading web' })), /^starting/);
});

test('knows who has the port', () => {
  const text = 'failed to set up container networking: Bind for 0.0.0.0:5432 failed: port is already allocated by container blog-db-1';
  assert.deepEqual(takenPort(text), { port: '5432', by: 'blog-db-1' });
  assert.deepEqual(failureOf(row({ state: 'failed', text, container: 'x', problem: problem(text) })), { words: 'port 5432 is taken', reason: 'Port 5432 is taken by blog-db-1.' });
  // Docker does not say who.
  const silent = 'Bind for 0.0.0.0:80 failed: port is already allocated by a container of another environment';
  assert.deepEqual(takenPort(silent), { port: '80', by: undefined });
  // But whoever sees all containers knows it.
  const container = (name: string, port: number) => ({ Id: name, Names: [`/${name}`], Ports: [{ IP: '0.0.0.0', PublicPort: port, PrivatePort: 80, Type: 'tcp' }] }) as unknown as ContainerSummary;
  assert.deepEqual(takenPort(silent, [container('other', 8080), container('web', 80)]), { port: '80', by: 'web' });
  assert.equal(whyTaken(takenPort(silent, [container('other', 8080)])!), 'Port 80 is free again.');
});

test('knows which volume is damaged', () => {
  const text = 'The volume shop_data is damaged and cannot be opened. This repairs it with what can still be read, and keeps …';
  assert.equal(damagedVolume(text), 'shop_data');
  const container = 'The files of the container 12 are damaged and cannot be opened. What is in its image …';
  assert.deepEqual([damagedVolume(container), hasDamagedFiles(container), hasDamagedFiles(text)], [undefined, true, false]);
  assert.equal(failureOf(row({ state: 'failed', text, container: 'x', problem: problem(text) })).words, 'volume damaged');
});

const container = (Id: string, service: string, State = 'running', more: Record<string, string> = {}): ContainerSummary =>
  ({ Id, Names: [`/shop-${service}-1`], Image: 'x', State, Status: '', Created: 0, Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': service, 'com.docker.compose.container-number': '1', ...more } }) as unknown as ContainerSummary;
const shop = (containers: EnvironmentContainer[], there: ContainerSummary[] = [], more: Partial<Environment> = {}): Project =>
  arrange(there, [{ name: 'shop', project: 'shop', container: null, volume: 'shop', containers, git: null, source: null, created: 0, used: null, operation: null, ...more } as unknown as Environment]).projects[0]!;
const dev = row({ name: 'shop-dev', service: null, isEnvironment: true, state: 'running', text: 'runs' });
const names = ({ items }: Project) => items.map(({ name, container }) => `${name} ${container?.Id ?? 'none'}`);

test('the containers of a project have the order of its file', () => {
  assert.deepEqual(names(shop([dev, row({ name: 'web' }), row({ name: 'api', service: 'api' })])), ['shop-dev none', 'web none', 'api none']);
});

test('what has waited for a failure still waits', () => {
  const stopped = { state: 'stopped' as const, text: 'not started' };
  const project = shop([row({ name: 'web', waitsFor: ['api'], ...stopped }), row({ name: 'api', service: 'api', waitsFor: ['db'], ...stopped }), row({ name: 'db', service: 'db', state: 'failed', text: 'x' })]);
  assert.deepEqual(project.items.map((item) => [item.heldBy, statusOfItem(item)]), [['api', 'waiting'], ['db', 'waiting'], [undefined, 'failed']]);
  assert.deepEqual(shop([row({ waitsFor: ['api'], ...stopped }), row({ name: 'api', service: 'api', ...stopped })]).items.map(({ heldBy }) => heldBy), [undefined, undefined]);
});

test('a project that stops is not one that is being made', () => {
  const operation = (command: string) => ({ operation: { command, started: 0, ended: null } as Environment['operation'] });
  const web = row({ state: 'running', text: 'runs', container: 'a' });
  const words = (command: string) => stateOfProject(shop([web], [container('a', 'web')], operation(command)), new Map(), 0);
  assert.deepEqual(words('stop'), { text: 'stopping' });
  assert.deepEqual(words('rm'), { text: 'removing' });
  assert.deepEqual(words('open'), { making: [{ size: 1, done: 1 }], text: 'starting' });
});

test('a container belongs to its row from the first moment', () => {
  assert.deepEqual(names(shop([row({})], [container('a', 'web', 'created')])), ['web a']);
  // While Compose replaces it, there are two.
  assert.deepEqual(names(shop([row({ container: 'new' })], [container('old', 'web', 'exited'), container('new', 'web')])), ['web new']);
  // With `scale`, each one has a row, and what somebody has added later has one too.
  const second = { ...container('b', 'web', 'running', { 'com.docker.compose.container-number': '2' }), Names: ['/shop-web-2'] };
  assert.deepEqual(names(shop([row({ container: 'a' })], [container('a', 'web'), second, container('c', 'cache')])), ['web a', 'cache c', 'web-2 b']);
});

test('a project says what is worst', () => {
  const state = (project: Project) => stateOfProject(project, new Map(), 0);
  const failed = shop([dev, row({ state: 'failed', text: 'ended with code 1' })]);
  assert.deepEqual([statusOfProject(failed), state(failed)], ['failed', { text: 'web failed', tone: 'bad' }]);
  const asks = shop([dev, built({ state: 'working', text: 'step 4 of 5: npm ci', problem: { ...problem('compose.yaml needs .env'), missing: { file: '.env', example: null } } })]);
  assert.deepEqual([statusOfItem(asks.items[1]!), statusOfProject(asks), state(asks)], ['asks', 'asks', { text: 'needs .env', tone: 'ask' }]);
  const made = shop([dev, built({ parts: [{ state: 'done' }, { state: 'working' }] })], [], { operation: { id: '1', command: 'create', project: 'shop', started: 0, ended: null, code: null, error: null } });
  assert.deepEqual(state(made), { making: [{ size: 1, done: 1 }, { size: 1, done: 0.5 }], text: 'starting, 0 of 2' });
});

test('a new container is in its row before the project knows it', () => {
  const container = { Id: 'c1', Names: ['/shop-dev'], Labels: { 'cauldron.environment': 'shop' } } as unknown as ContainerSummary;
  const { environment } = shop([row({ name: 'shop-dev', service: null, isEnvironment: true }), row({ name: 'api', service: 'api' })]);
  const { projects, others } = arrange([container], [environment!]);
  assert.deepEqual(projects[0]!.items.map((item) => [item.name, item.container?.Id]), [['shop-dev', 'c1'], ['api', undefined]]);
  assert.deepEqual(others, []);
});

test('a project says what people have to bring along', () => {
  const waits = shop([dev, built({ state: 'waiting', text: 'waits for STRIPE_KEY and ~/.aws', lacks: ['STRIPE_KEY', '~/.aws'] })]);
  assert.deepEqual([statusOfProject(waits), stateOfProject(waits, new Map(), 0)], ['asks', { text: 'needs STRIPE_KEY and ~/.aws', tone: 'ask' }]);
});

test('what only starts when somebody needs it is not missing', () => {
  const web = { Id: 'c1', State: 'running', Status: 'Up 1 minute', Names: ['/shop-web-1'], Labels: {} } as unknown as ContainerSummary;
  const mail = { Id: 'c2', State: 'created', Status: 'Created', Names: ['/shop-mail-1'], Labels: {} } as unknown as ContainerSummary;
  const { environment } = shop([row({ state: 'running', container: 'c1' }), row({ name: 'mail', service: 'mail', state: 'stopped', container: 'c2', starts: 'onDemand', text: 'starts when needed' })]);
  const project = arrange([web, mail], [{ ...environment!, operation: null }]).projects[0]!;
  assert.doesNotMatch(stateOfProject(project, new Map(), 0).text, / of /);
  // The page was closed while it ran.
  const lost = { ...mail, State: 'exited', Status: 'Exited (255) 1 minute ago' } as unknown as ContainerSummary;
  const again = arrange([web, lost], [{ ...environment!, operation: null }]).projects[0]!;
  assert.deepEqual([statusOfItem(again.items[1]!), statusOfProject(again)], ['exited', 'running']);
});

test('an image that is not there is one in plain words', () => {
  const reason = (text: string) => missingImage(text)?.reason;
  assert.equal(reason('manifest for acme/tool:latest not found: manifest unknown: manifest unknown'), 'Docker Hub has no image acme/tool with the tag “latest”.');
  assert.equal(reason('manifest for ghcr.io/acme/tool:2 not found: manifest unknown'), 'ghcr.io has no image acme/tool with the tag “2”.');
  assert.equal(reason('manifest for localhost:5000/tool not found: manifest unknown'), 'localhost:5000 has no image tool.');
  assert.equal(reason('pull access denied for acme/tool, repository does not exist or may require authorization'), 'Docker Hub has no image acme/tool, or it needs a login.');
  assert.equal(reason('ended with code 1'), undefined);
});
