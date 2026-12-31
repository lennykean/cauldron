import { readFileSync } from 'node:fs';
import type { CauldronClient, DockerClient } from '@cauldron/api-client';
import type { Shown } from '../src/protocol.ts';
import { expect, test, type Workbench } from './workbench.ts';

declare const docker: DockerClient;
declare const cauldron: CauldronClient;
declare function show(shown: Shown): void;

const web = (image = 'nginx:alpine', port = 8080) => `services:\n  web:\n    image: ${image}\n    ports: ["${port}:80"]\n    stop_signal: KILL\n`;

const write = ({ page }: Workbench, text: string) =>
  page.evaluate((text) => cauldron.files.write({ volume: 'site' }, '/compose.yaml', new TextEncoder().encode(text)), text);

const read = ({ page }: Workbench, volume: string) =>
  page.evaluate(async (volume) => new TextDecoder().decode(await cauldron.files.read({ volume }, '/compose.yaml')), volume);

/** The editor opens a project preview when it starts a Compose file. Both views follow the same engine operation. */
async function start(workbench: Workbench, compose: string, owner?: string): Promise<void> {
  const { page, view } = workbench;
  await expect(view.getByRole('combobox')).toBeVisible();
  await page.evaluate(() => docker.volumes.create({ Name: 'site' }));
  await write(workbench, compose);
  await page.evaluate(() => show({ view: 'preview', params: { address: 'http://localhost:8080', project: 'site' } }));
  await expect(view.getByRole('textbox', { name: 'Address' })).toHaveValue('localhost:8080');
  await expect(view.getByRole('heading', { name: owner ? `localhost:8080 belongs to ${owner}` : 'Nothing at localhost:8080' })).toBeVisible();
  // Detach the initiating reader. Only Stop interrupts the operation.
  await page.evaluate(async () => (await cauldron.projects.up({ volume: 'site', folder: '/' }, { detach: true })).cancel());
}

test('begins with a field, development and container actions', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: '' });
  await expect(view.getByRole('heading', { name: 'Get started' })).toBeVisible();
  await expect(view.getByRole('combobox')).toBeFocused();
  await expect(view.getByText(/^CPU <?\d+\.\d cores? · Memory \d+(?:\.\d+)? (?:B|kB|MB|GB|TB)\b/)).toBeVisible();
  const development = view.getByRole('region', { name: 'Development' });
  const containers = view.getByRole('region', { name: 'Containers' });
  await expect(development.getByRole('button').first()).toHaveAccessibleName('Create Environment');
  await expect(development.getByRole('button').nth(1)).toHaveAccessibleName('Linux (built in)');
  await expect(development.getByRole('button', { name: 'Python and Node.js' })).toBeVisible();
  await expect(containers.getByRole('button').first()).toHaveAccessibleName('Run Container from Image');
  await development.getByRole('button', { name: 'Create Environment' }).click();
  await expect(view.getByRole('menuitem').first()).toContainText('Linux (built in)');
  await expect(view.getByRole('menuitem').first()).toContainText('Shell, Git and Vim. No download.');
  await expect(view.getByRole('menuitem', { name: 'Rust' })).toBeVisible();
  await workbench.page.keyboard.press('Escape');
  await expect(development.getByRole('button', { name: 'Create Environment' })).toBeFocused();
  await view.getByRole('button', { name: 'Examples' }).click();
  await expect(view.getByRole('heading', { name: 'Docker Awesome Compose' })).toBeVisible();
  const items = view.getByRole('list', { name: 'Compose examples' }).getByRole('listitem');
  const examples = [
    ['Gitea', 'PostgreSQL', 'gitea-postgres'],
    ['WordPress', 'MariaDB', 'wordpress-mysql'],
    ['pgAdmin', 'PostgreSQL', 'postgresql-pgadmin'],
  ];
  await expect(items).toHaveCount(examples.length);
  for (const [title, database, folder] of examples) {
    const item = items.filter({ hasText: title });
    const address = `https://github.com/docker/awesome-compose/blob/master/${folder}/compose.yaml`;
    const source = item.getByRole('link', { name: `${title} source` });
    await expect(item).toContainText(database);
    await expect(item.getByRole('button', { name: `Review ${title}` })).toBeVisible();
    await expect(source).toHaveAttribute('href', address);
    await source.click();
    expect((await workbench.done()).at(-1)).toEqual({ action: 'browse', address });
  }
  await workbench.page.keyboard.press('Escape');
  await expect(view.getByRole('heading', { name: 'Get started' })).toBeVisible();
});

test('reviews Gitea and PostgreSQL without starting services or replacing an existing project', async ({ workbench }) => {
  const { page } = workbench;
  const compose = readFileSync(new URL('../../examples/gitea-postgres/compose.yaml', import.meta.url), 'utf8');
  await page.addInitScript((repositories) => {
    if (window === window.top) Object.assign(window, { repositories });
  }, {
    'github.com/docker/awesome-compose': { branches: ['master'], files: { 'gitea-postgres/compose.yaml': compose } },
  });
  const view = await workbench.open('containers', {}, { run: 'none', realProjects: true });
  const original = web() + '# Local changes\n';
  await page.evaluate(async (text) => {
    const name = 'gitea-postgres';
    for await (const event of await cauldron.environments.create({ name, from: { folder: name }, runsOnly: true })) {
      if (event.type === 'end' && event.code !== 0) throw new Error(event.error ?? `exit ${event.code}`);
    }
    await cauldron.files.write({ volume: name }, '/compose.yaml', new TextEncoder().encode(text));
  }, original);
  await expect(workbench.row('gitea-postgres')).toBeVisible();
  await view.locator('header').getByRole('button', { name: 'More' }).click();
  await view.getByRole('menuitem', { name: 'Examples' }).click();
  await view.getByRole('button', { name: 'Review Gitea' }).click();
  const review = view.getByRole('form', { name: 'A Compose file' });
  await expect(review.getByRole('heading', { name: 'Run gitea-postgres-2' })).toBeVisible();
  const services = review.getByRole('table', { name: 'Containers' });
  const gitea = services.getByRole('row').filter({ hasText: 'gitea/gitea:latest' });
  await expect(gitea.getByRole('cell', { name: 'gitea', exact: true })).toBeVisible();
  await expect(gitea.getByRole('cell', { name: '3000' })).toBeVisible();
  await expect(services.getByRole('row').filter({ hasText: 'postgres:alpine' }).getByRole('cell', { name: 'db', exact: true })).toBeVisible();
  await expect(review.getByRole('button', { name: 'Run', exact: true })).toBeEnabled();
  await review.getByRole('button', { name: 'the files in github.com/docker/awesome-compose' }).click();
  const shown = await review.locator('pre').textContent();
  expect(shown === compose).toBe(true);
  await expect.poll(() => page.evaluate(async () => {
    const project = (await cauldron.environments.list()).find(({ name }) => name === 'gitea-postgres-2');
    return { source: project?.source, runsOnly: project?.runsOnly, code: project?.operation?.code };
  })).toMatchObject({
    source: { git: 'https://github.com/docker/awesome-compose', branch: 'master', path: 'gitea-postgres' },
    runsOnly: true,
    code: 0,
  });
  expect(await page.evaluate(async () => (await docker.containers.list({ all: true })).length)).toBe(0);
  expect(await workbench.done()).toEqual([]);
  await review.getByRole('button', { name: 'Back' }).click();
  await expect.poll(() => page.evaluate(async () => (await cauldron.environments.list()).map(({ name }) => name))).toEqual(['gitea-postgres']);
  expect(await read(workbench, 'gitea-postgres')).toBe(original);
});

test('the template menu and Clone Repository keep keyboard control in the field', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  await view.getByRole('button', { name: 'Create Environment' }).click();
  await view.getByRole('menuitem', { name: 'Rust' }).click();
  const name = view.getByRole('combobox', { name: 'Environment name' });
  await expect(name).toBeFocused();
  await name.fill('crate');
  await expect(view.getByRole('option')).toContainText('Create Environment crate');
  await expect(view.getByRole('option')).toContainText('with Rust');
  await name.press('Escape');
  await view.getByRole('button', { name: 'Clone Repository' }).click();
  const git = view.getByRole('combobox', { name: 'Git URL' });
  await expect(git).toBeFocused();
  await git.fill('nginx');
  await expect(view.getByRole('option')).toHaveCount(0);
  await git.fill('acme/shop');
  await expect(view.getByRole('option')).toHaveCount(2);
  await expect(view.getByRole('option').last()).toContainText('Clone without Running');
  await git.press('Escape');
  await expect(view.getByRole('combobox', { name: 'Open, clone or run' })).toBeFocused();
  await view.getByRole('button', { name: 'Clone Repository' }).click();
  await workbench.enter('acme/shop');
  await expect(workbench.row('shop-dev')).toBeVisible();
  expect(await workbench.done()).toEqual([{ action: 'work', environment: 'shop' }]);
});

test('Run Container from Image and Browse Images open the run and pull searches', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: '' });
  await view.getByRole('button', { name: 'Run Container from Image' }).click();
  await expect(workbench.view.getByRole('heading', { name: 'Run container' })).toBeVisible();
  await workbench.turnTo('Containers');
  await view.getByRole('button', { name: 'Browse Images' }).click();
  await expect(workbench.view.getByRole('heading', { name: 'Pull image' })).toBeVisible();
  expect(await workbench.done()).toEqual([{ action: 'open', view: 'run', params: {} }, { action: 'open', view: 'pull', params: {} }]);
});

test('offers the editor terminal only when the host provides one', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: '', size: { width: 220, height: 800 } });
  const field = view.getByRole('combobox');
  const terminal = view.getByRole('button', { name: 'Open Terminal', exact: true });
  await expect(field).toBeFocused();
  await expect(terminal).toHaveCount(0);
  // The standalone workbench records the request but has no terminal of its own.
  await field.evaluate(() => window.postMessage({ type: 'show', view: 'containers', params: {}, canOpenTerminal: true }, location.origin));
  await expect(terminal).toBeInViewport({ ratio: 1 });
  await field.focus();
  await workbench.page.keyboard.press('Tab');
  await expect(terminal).toBeFocused();
  await workbench.page.keyboard.press('Enter');
  expect(await workbench.done()).toEqual([{ action: 'terminal' }]);
});

test('keeps the Get started actions in view in a narrow split', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: '' });
  for (const width of [220, 240, 320, 360, 620]) {
    await workbench.page.setViewportSize({ width, height: 800 });
    for (const name of ['Create Environment', 'Python and Node.js', 'Open Folder', 'Customize folder', 'Clone Repository', 'Run Container from Image', 'nginx', 'Run Compose File', 'Paste Compose file', 'Browse Images', 'Examples']) {
      const action = view.getByRole('button', { name, exact: true });
      await expect(action, `${name} at ${width}`).toBeInViewport({ ratio: 1 });
    }
  }
  await workbench.page.setViewportSize({ width: 220, height: 800 });
  await view.getByRole('button', { name: 'nginx', exact: true }).click();
  await expect(view.getByRole('combobox')).toHaveValue('nginx');
});

test('leads from one click to the app, with its files next to it', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none', realProjects: true });
  await view.getByRole('button', { name: 'Paste Compose file' }).click();
  await view.getByRole('textbox', { name: 'Compose file' }).fill(web());
  await view.getByRole('textbox', { name: 'Name', exact: true }).fill('site');
  await view.getByRole('button', { name: 'Run', exact: true }).click();
  const project = workbench.row('site');
  await expect(project).toContainText('running for');
  await project.getByRole('button', { name: 'More' }).click();
  await view.getByRole('menuitem', { name: 'Edit compose.yaml' }).click();
  expect(await read(workbench, 'site')).toBe(web());
  await project.getByRole('link', { name: '8080' }).click();
  await expect(view.getByRole('textbox', { name: 'Address' })).toHaveValue('localhost:8080');
  await expect(view.frameLocator('iframe').getByRole('heading', { name: 'Welcome to nginx!' })).toBeVisible();
  expect(await workbench.done()).toEqual([
    { action: 'files', volume: 'site', path: '/compose.yaml' },
    { action: 'open', view: 'preview', params: { address: 'http://localhost:8080/' }, beside: true },
  ]);

  const changed = web('nginx:alpine', 8081) + '# Local changes\n';
  await write(workbench, changed);
  await workbench.turnTo('Containers');
  await project.getByRole('button', { name: 'More' }).click();
  await view.getByRole('menuitem', { name: 'Apply compose.yaml' }).click();
  await project.getByRole('link', { name: '8081' }).click();
  await expect(view.getByRole('textbox', { name: 'Address' })).toHaveValue('localhost:8081');
  await expect(view.frameLocator('iframe').getByRole('heading', { name: 'Welcome to nginx!' })).toBeVisible();
  expect(await read(workbench, 'site')).toBe(changed);
});

test('shows how the images arrive, and stops when somebody wants that', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: '' });
  await start(workbench, web() + '  db:\n    image: postgres:17-alpine\n  cache:\n    image: redis:alpine\n');
  // The preview is in front now.
  const preview = workbench.view;
  await expect(preview.getByRole('heading', { name: 'Starting site' })).toBeVisible();
  await expect(preview.getByText(/^Pulling 3 images, .*MB/)).toBeVisible();
  const image = preview.getByRole('list', { name: 'Steps' }).getByRole('listitem').filter({ hasText: 'postgres:17-alpine' });
  await expect(image).toContainText(/MB of .*MB/);
  await expect(image.getByRole('progressbar')).toBeVisible();

  // The list behind it says the same in one line.
  await workbench.turnTo('Containers');
  const strip = view.getByRole('region', { name: 'Starting site' });
  await expect(strip).toContainText(/Pulling 3 images.*MB/);
  await strip.getByRole('button', { name: 'Stop' }).click();
  await expect(strip).toHaveCount(0);
  await expect(view.getByRole('heading', { name: 'Get started' })).toBeVisible();
  await expect(view.getByRole('alert')).toHaveCount(0);
  await expect.poll(() => workbench.page.evaluate(async () => (await cauldron.projects.operations()).at(-1))).toMatchObject({ project: 'site', command: 'up', code: 130 });
});

test('says what went wrong, and tries again', async ({ workbench }) => {
  await workbench.open('containers', {}, { run: 'none' });
  await start(workbench, web('nginx:missing'));
  await expect(workbench.view.getByRole('heading', { name: 'Could not start site' })).toBeVisible();
  await expect(workbench.view.getByRole('alert')).toContainText('nginx:missing');
  await write(workbench, web());
  await workbench.view.getByRole('button', { name: 'Try Again' }).click();
  await expect(workbench.view.frameLocator('iframe').getByRole('heading', { name: 'Welcome to nginx!' })).toBeVisible();
  await expect(workbench.view.getByRole('alert')).toHaveCount(0);
});

test('says so when a port is taken, in the list too', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: '' });
  await workbench.page.evaluate(async () => {
    // Leave the site's image to pull so both views can follow the operation before it fails.
    for await (const _ of await docker.images.pull('nginx:alpine-slim'));
    const { Id } = await docker.containers.create({ name: 'other', Image: 'nginx:alpine-slim', HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '8080' }] } } });
    await docker.containers.start(Id);
  });
  await expect(workbench.row('other')).toBeVisible();
  await start(workbench, web(), 'other');
  // The port answers, but with the page of somebody else.
  await expect(workbench.view.getByRole('heading', { name: 'Could not start site' })).toBeVisible();
  await expect(workbench.view.getByRole('alert')).toContainText('Port 8080 is taken by other.');
  await expect(workbench.view.frameLocator('iframe').getByRole('heading', { name: 'Welcome to nginx!' })).toHaveCount(0);
  await workbench.turnTo('Containers');
  const strip = view.getByRole('alert');
  await expect(strip).toContainText('port is already allocated');
  await strip.getByRole('button', { name: 'Close' }).click();
  await expect(strip).toHaveCount(0);
});

test('runs an image with nothing but its name, and shows how to get to it', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: '' });
  await view.getByRole('button', { name: 'nginx', exact: true }).click();
  // The link only writes the name, so that somebody sees how it is done.
  await expect(view.getByRole('combobox')).toHaveValue('nginx');
  await view.getByRole('combobox').fill('nginx:alpine');
  await expect(view.getByRole('option', { name: 'Run nginx:alpine', exact: false }).first()).toContainText('localhost:8080');
  await workbench.page.keyboard.press('Enter');
  const web = workbench.row('nginx');
  await expect(web).toContainText('running for', { timeout: 20_000 });
  await expect(web).toHaveAttribute('aria-selected', 'true');
  await expect(web).toHaveAttribute('aria-expanded', 'true');
  await view.getByRole('button', { name: 'localhost:8080', exact: true }).click();
  await expect(workbench.view.frameLocator('iframe').getByRole('heading', { name: 'Welcome to nginx!' })).toBeVisible();

  // A second one gets along with the first.
  await workbench.turnTo('Containers');
  await workbench.enter('nginx:alpine');
  await expect(workbench.row('nginx-2').getByRole('link', { name: '8081' })).toBeVisible({ timeout: 20_000 });
  await expect(view.getByText('8080 taken by nginx')).toBeVisible();

  // Whoever writes the port hears it before Enter.
  await view.getByRole('combobox').fill('docker run -d -p 8080:80 nginx:alpine');
  await expect(view.getByRole('option').first()).toContainText('port 8080 is taken by nginx');
  await expect(view.getByRole('option').nth(1)).toContainText('localhost:8082');
});

test('asks for what an image has missed, and takes the answer with Enter', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: '' });
  await workbench.enter('postgres:17-alpine');
  const row = workbench.row('postgres');
  await expect(row).toContainText('needs input', { timeout: 30_000 });
  const field = view.getByRole('textbox', { name: 'POSTGRES_PASSWORD' });
  await expect(field).toHaveValue(/^[a-z]+-[a-z]+-[a-z]+-\d{4}$/);
  await expect(field).toBeFocused();
  const password = await field.inputValue();
  // Whoever goes on with something else keeps the cursor, and finds the same password again.
  await view.getByRole('combobox').fill('red');
  await expect(field).toHaveCount(0);
  await view.getByRole('combobox').fill('');
  await expect(field).toHaveValue(password);
  await expect(view.getByRole('combobox')).toBeFocused();
  await field.press('Enter');
  await expect(row).toContainText('running for', { timeout: 20_000 });
  await expect(view.getByRole('button', { name: 'postgres-data' })).toBeVisible();
  // It is not on the screen before somebody wants to see it.
  await expect(view.getByText(password)).toHaveCount(0);
  await view.getByRole('button', { name: 'Show', exact: true }).click();
  await expect(view.getByText(password)).toBeVisible();

  // The data stays, unless somebody says something else.
  await row.hover();
  await row.getByRole('button', { name: 'Remove…' }).click();
  const question = view.getByRole('alertdialog', { name: 'Remove “postgres”?' });
  await expect(question).toContainText('Permanently delete the volume “postgres-data”.');
  await question.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(row).toHaveCount(0);
  expect(await workbench.page.evaluate(async () => (await docker.volumes.list()).map(({ Name }) => Name))).toContain('postgres-data');
});

test('a refused answer keeps its value and shows the port owner beside Run', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  const { original, other } = await workbench.page.evaluate(async () => {
    const { containers } = docker;
    const original = await containers.create({ name: 'catalog', Image: 'postgres:17-alpine', HostConfig: { PortBindings: { '5432/tcp': [{ HostPort: '8219' }] } } });
    await containers.start(original.Id);
    await containers.wait(original.Id);
    const other = await containers.create({ name: 'other', Image: 'nginx:alpine', HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '8219' }] } } });
    await containers.start(other.Id);
    return { original: original.Id, other: other.Id };
  });
  const form = view.getByRole('form', { name: 'Environment variables · catalog' });
  const field = form.getByRole('textbox', { name: 'POSTGRES_PASSWORD' });
  const run = form.getByRole('button', { name: 'Run' });
  const problem = form.getByRole('alert');
  await field.fill('first');
  await run.click();
  await expect(problem).toHaveText('Port 8219 is taken by other.');
  await expect(field).toHaveValue('first');
  expect((await workbench.done()).filter(({ action }) => action === 'notify')).toEqual([]);
  await field.fill('second');
  await expect(problem).toHaveCount(0);
  await run.click();
  await expect(problem).toBeVisible();
  await workbench.page.evaluate((id) => docker.containers.stop(id), other);
  await run.click();
  await expect(workbench.row('catalog')).toContainText('running for', { timeout: 20_000 });
  await expect(problem).toHaveCount(0);
  expect(await workbench.page.evaluate((id) => docker.containers.inspect(id).then(({ Config }) => Config.Env), original)).toContain('POSTGRES_PASSWORD=second');
});

test('an image without a port runs in a terminal', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  await view.getByRole('combobox').fill('python:3.13-alpine');
  await expect(view.getByRole('option').first()).toContainText('in a terminal');
  await expect(view.getByRole('option').last()).toContainText('Create Environment with python:3.13-alpine');
  await workbench.page.keyboard.press('Enter');
  await expect.poll(() => workbench.done()).toEqual([{ action: 'type', command: 'cauldron run -it --rm python:3.13-alpine', runs: true }]);
  await expect(view.getByRole('combobox')).toHaveValue('');
});

test('says so if there is no such image, and what it could be', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: '' });
  await view.getByRole('combobox').fill('postgress:17-alpine');
  await expect(view.getByRole('option').first()).toContainText('Docker Hub has no postgress:17-alpine');
  await view.getByRole('combobox').fill('no/such-image:1');
  await workbench.page.keyboard.press('Enter');
  await expect(view.getByRole('alert')).toContainText('no/such-image');
  await expect(view.getByRole('combobox')).toHaveValue('no/such-image:1');
});

test('Enter on a typing mistake or on several words makes no project', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: '' });
  const options = view.getByRole('option');
  await view.getByRole('combobox').fill('ngnixx');
  await expect(options.first()).toContainText('Run nginx');
  await expect(options.first()).toContainText('Docker Hub has no');
  // Only for somebody who chooses it.
  await expect(options.last()).toContainText('Create Environment ngnixx');

  // Whoever is faster than the answer gets the same offer.
  await view.getByRole('combobox').fill('');
  await workbench.enter('rediss');
  await expect(view.getByText('Docker Hub has no image rediss')).toBeVisible();
  await expect(view.getByRole('button', { name: 'Run redis', exact: true })).toBeVisible();

  await view.getByRole('combobox').fill('web server');
  await expect(options.first()).toContainText('Search Docker Hub for web server…');
  await workbench.page.keyboard.press('Enter');
  expect(await workbench.done()).toContainEqual({ action: 'open', view: 'run', params: { search: 'web server' } });
  // And the button next to the field takes the words along, too.
  const list = await workbench.open('containers');
  await list.getByRole('combobox').fill('web server');
  await list.getByRole('button', { name: 'Run…' }).click();
  expect(await workbench.done()).toContainEqual({ action: 'open', view: 'run', params: { search: 'web server' } });
});

test('runs a whole command at once, and only once', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  await view.getByRole('combobox').fill('docker run -d --name web -p 8080:80 nginx:alpine');
  await expect(view.getByRole('option').first()).toHaveText(/Run nginx:alpine as web.*localhost:8080/);
  await workbench.page.keyboard.press('Enter');
  await expect(workbench.row('web')).toContainText('running for', { timeout: 20_000 });

  // From another place, such as a link. The list shows it.
  await workbench.open('run', { image: 'docker run -d --name web nginx:alpine', start: true }, { run: 'none' });
  await expect(workbench.row('web')).toContainText('running for', { timeout: 20_000 });
});

test('shows the options first when somebody wants that', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  await view.getByRole('combobox').fill('nginx:alpine');
  await view.getByRole('option', { name: 'Run nginx:alpine with Options…' }).click();
  await expect(workbench.view.getByRole('heading', { name: 'Run nginx:alpine' })).toBeVisible();
  // The image has filled in the form.
  await expect(workbench.view.getByLabel('Port outside')).toHaveValue('8080');
  await workbench.view.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(workbench.row('nginx')).toContainText('running for', { timeout: 20_000 });
});
