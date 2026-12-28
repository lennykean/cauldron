import type { DockerClient } from '@cauldron/api-client';
import { expect, test } from './workbench.ts';

declare const docker: DockerClient;

test('the form writes the command', async ({ workbench }) => {
  const view = await workbench.open('run', { image: 'postgres:17-alpine' }, { run: 'none' });
  const command = view.getByLabel('docker run command');
  // The image says the rest.
  await expect(command).toHaveValue(['cauldron run -d', '--name postgres', '-p 5432:5432', '-v postgres-data:/var/lib/postgresql/data', 'postgres:17-alpine'].join(' \\\n  '));
  await expect(view.getByText(/· Pulled$/)).toBeVisible();

  await view.getByLabel('Name', { exact: true }).fill('db');
  await view.getByLabel('Volume', { exact: true }).fill('db-data');
  await view.getByRole('button', { name: 'Add Variable' }).click();
  await expect(view.getByLabel('Variable')).toBeFocused();
  await view.getByLabel('Variable').fill('POSTGRES_PASSWORD');
  await view.getByLabel('Value').fill('open sesame');
  await expect(command).toHaveValue(
    ['cauldron run -d', '--name db', '-p 5432:5432', '-v db-data:/var/lib/postgresql/data', "-e 'POSTGRES_PASSWORD=open sesame'", 'postgres:17-alpine'].join(' \\\n  '),
  );
});

test('a command fills in the form', async ({ workbench }) => {
  const view = await workbench.open('run', { image: 'nginx:alpine' }, { run: 'none' });
  const command = view.getByLabel('docker run command');
  await command.fill('docker run --rm -it -p 127.0.0.1:8080:80 -v site:/srv:ro -m 512m --network none alpine sh -c "echo hi"');
  await expect(view.getByLabel('Image')).toHaveValue('alpine');
  await expect(view.getByLabel('Command', { exact: true })).toHaveValue("sh -c 'echo hi'");
  await expect(view.getByLabel('Port outside')).toHaveValue('127.0.0.1:8080');
  await expect(view.getByLabel('Path in the container')).toHaveValue('/srv');
  await expect(view.getByLabel('Read only')).toBeChecked();
  await expect(view.getByLabel('Network')).toHaveValue('none');
  await expect(view.getByLabel('Restart policy')).toHaveValue('remove');
  // Something among the other options opens them.
  await expect(view.getByLabel('Memory limit')).toHaveValue('512m');

  await command.fill('docker run --rm -it --publish');
  await expect(view.getByRole('alert')).toContainText('--publish');
  await view.getByRole('button', { name: 'Undo' }).click();
  await expect(command).toHaveValue(/^cauldron run -it --rm/);
});

test('a TTY without stdin is not interactive', async ({ workbench }) => {
  const view = await workbench.open('run', { image: 'docker run -dt alpine sh' }, { run: 'none' });
  await expect(view.getByRole('checkbox', { name: 'TTY only' })).toBeChecked();
  await expect(view.getByRole('checkbox', { name: 'Interactive' })).toHaveCount(0);
  await view.getByLabel('docker run command').fill('docker run -it alpine sh');
  await expect(view.getByRole('checkbox', { name: 'Interactive' })).toBeChecked();
});

test('the field for the image takes a whole command too', async ({ workbench }) => {
  const view = await workbench.open('run', { image: 'redis:alpine' }, { run: 'none' });
  const image = view.getByLabel('Image');
  await image.fill('');
  await image.pressSequentially('docker run -d --name web -p 8080:80 nginx:alpine');
  // The form follows while somebody types, and the command stays until they leave the field.
  await expect(view.getByLabel('Name', { exact: true })).toHaveValue('web');
  await expect(view.getByLabel('Port outside')).toHaveValue('8080');
  await expect(image).toHaveValue('docker run -d --name web -p 8080:80 nginx:alpine');
  await image.press('Enter');
  await expect(workbench.row('web')).toContainText('8080', { timeout: 20_000 });
});

test('says what it cannot do with a command in the field for the image', async ({ workbench }) => {
  const view = await workbench.open('run', { image: 'redis:alpine' }, { run: 'none' });
  const image = view.getByLabel('Image');
  await image.fill('');
  await image.pressSequentially('docker run --gpus');
  await expect(view.getByText('--gpus')).toHaveCount(0);
  await image.pressSequentially(' all nginx');
  await view.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(view.getByText('--gpus is not supported here')).toBeVisible();
  await expect(image).toBeFocused();
  await expect(image).toHaveValue('docker run --gpus all nginx');
  await image.fill('nginx alpine');
  await expect(view.getByText('This is not the name of an image')).toBeVisible();
  await image.fill('nginx:alpine');
  await image.blur();
  await expect(view.getByText(/Pulled$/)).toBeVisible();
});

test('says what is in the way', async ({ workbench }) => {
  const view = await workbench.open('run', { image: 'docker run -d --name stack-db-1 -p 8081:80 nginx:alpine' });
  // The field can say it in a tooltip as well.
  await expect(view.getByRole('paragraph').filter({ hasText: 'Name already in use' })).toBeVisible();
  const problem = view.getByText('stack-web-1 uses port 8081');
  await expect(problem).toBeVisible();
  await view.getByRole('button', { name: 'Run', exact: true }).click();
  expect(await workbench.opened('container')).toBeUndefined();
  await view.getByRole('button', { name: 'Use 8082' }).click();
  await expect(view.getByLabel('Port outside')).toHaveValue('8082');
  await expect(problem).toHaveCount(0);
});

test('runs an image that is here', async ({ workbench }) => {
  const view = await workbench.open('run', { image: 'nginx:alpine' }, { run: 'none' });
  await expect(view.getByLabel('Port outside')).toHaveValue('8080');
  await view.getByLabel('Name', { exact: true }).fill('web');
  await view.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(workbench.row('web')).toContainText('running for', { timeout: 20_000 });
  await expect(workbench.row('web')).toContainText('8080');
});

test('pulls an image first, and shows how', async ({ workbench }) => {
  const view = await workbench.open('run', { image: 'redis:alpine' }, { run: '' });
  await expect(view.getByText(/MB download$/)).toBeVisible();
  await view.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(workbench.row('redis')).toContainText('downloading');
  await expect(workbench.row('redis')).toContainText('running for', { timeout: 20_000 });
});

test('leaves nothing behind when a container does not start', async ({ workbench }) => {
  const view = await workbench.open('run', { image: 'docker run -d --name broken alpine /no/such/program' }, { run: 'none' });
  await view.getByRole('button', { name: 'Run', exact: true }).click();
  const list = workbench.view;
  await expect(list.getByText('/no/such/program')).toBeVisible({ timeout: 20_000 });
  await expect(list.getByRole('button', { name: 'Try Again' })).toBeVisible();
  expect(await workbench.page.evaluate(async () => (await docker.containers.list({ all: true })).length)).toBe(0);
  await workbench.row('broken').getByRole('button', { name: 'Close' }).click();
  await expect(workbench.row('broken')).toHaveCount(0);
});

test('starts from a container, and can replace it', async ({ workbench }) => {
  const view = await workbench.open('run', { container: 'stack-db-1' });
  await expect(view.getByRole('heading', { name: 'Duplicate stack-db-1' })).toBeVisible();
  await expect(view.getByLabel('Image')).toHaveValue('postgres:17-alpine');
  await expect(view.getByLabel('Name', { exact: true })).toHaveValue('stack-db-2');
  await view.getByText('Replace stack-db-1').click();
  await expect(view.getByLabel('Name', { exact: true })).toHaveValue('stack-db-1');
  await expect(view.getByText('Name already in use')).toHaveCount(0);
});

test('finds an image, and runs it without a form', async ({ workbench }) => {
  const view = await workbench.open('run', {}, { run: 'none' });
  await expect(view.getByRole('heading', { name: 'Run container' })).toBeVisible();
  const field = view.getByRole('textbox');
  await expect(field).toBeFocused();
  await field.fill('redis');
  await view.getByRole('button', { name: 'Run redis', exact: true }).click();
  await expect(workbench.row('redis')).toContainText('running for', { timeout: 20_000 });
});

test('looks for a word from the list on the page that runs images', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  await view.getByRole('combobox').fill('redis');
  await view.getByRole('option', { name: /Search Docker Hub for redis/ }).click();
  await expect(view.getByRole('heading', { name: 'Run container' })).toBeVisible();
  await expect(view.getByRole('textbox')).toHaveValue('redis');
  await expect(view.getByRole('button', { name: 'Run redis', exact: true })).toBeVisible();
});

test('says that there is no such image, and offers others', async ({ workbench }) => {
  const view = await workbench.open('containers', {}, { run: 'none' });
  const field = view.getByRole('combobox');
  await field.fill('acme/redis:1');
  await field.press('Enter');
  await expect(view.getByText('Docker Hub has no image acme/redis, or it needs a login')).toBeVisible();
  await expect(view.getByText('pull access denied')).toHaveCount(0);
  await view.getByRole('button', { name: 'Run redis', exact: true }).click();
  await expect(workbench.row('redis')).toContainText('running for', { timeout: 20_000 });
  await expect(view.getByText('Docker Hub has no image')).toHaveCount(0);
});
