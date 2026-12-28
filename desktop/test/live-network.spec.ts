import type { CauldronClient, DockerClient } from '@cauldron/api-client';
import { expect, test, type Workbench } from './workbench.ts';

declare const docker: DockerClient;
declare const cauldron: CauldronClient;

/** Runs a script in a new container on the front network. */
const runScript = (workbench: Workbench, name: string, script: string) =>
  workbench.page.evaluate(
    async ({ name, script }) => {
      for await (const _ of await docker.images.pull('alpine'));
      const { Id } = await docker.containers.create({ name, Image: 'alpine', Cmd: ['sh', '-c', script], NetworkingConfig: { EndpointsConfig: { stack_front: {} } } });
      await docker.containers.start(Id);
      return Id;
    },
    { name, script },
  );

test('shows what runs, and opens what somebody chooses', async ({ workbench }) => {
  const view = await workbench.open('map', {});
  await expect(view.getByRole('heading', { name: 'Live Network' })).toBeVisible();
  await expect(view.getByText('3 containers')).toBeVisible();
  // Each service depends on the one to its right.
  const middle = async (name: string) => {
    const box = await view.getByRole('button', { name: `stack-${name}-1` }).locator('> *').first().boundingBox();
    return box!.x + box!.width / 2;
  };
  const [web, client, db] = [await middle('web'), await middle('client'), await middle('db')];
  expect(web).toBeLessThan(client - 80);
  expect(client).toBeLessThan(db - 80);
  await view.getByRole('button', { name: 'localhost:8081' }).click();
  expect(await workbench.opened('preview')).toEqual({ address: 'http://localhost:8081/' });
});

test('says what runs in a container, and opens it', async ({ workbench }) => {
  const view = await workbench.open('map', {});
  const db = view.getByRole('button', { name: 'stack-db-1' });
  await db.focus();
  await workbench.page.keyboard.press('Shift+Tab');
  await workbench.page.keyboard.press('Tab');
  const card = view.getByRole('tooltip').filter({ hasText: 'stack-db-1' });
  await expect(card).toContainText('postgres:17-alpine');
  await expect(card).toContainText('Running and healthy');
  await expect(card.getByRole('row')).not.toHaveCount(0);
  await expect(card).toContainText('postgres: walwriter');
  await workbench.page.keyboard.press('Enter');
  expect(await workbench.opened('container')).toBeTruthy();
});

test('says below its name why something cannot be reached', async ({ workbench }) => {
  const view = await workbench.open('map', {});
  await expect(view.getByText('3 containers')).toBeVisible();
  await runScript(workbench, 'mailer', 'while true; do wget -q -O - http://localhost:25; wget -q -O - http://client:9000; wget -q -O - https://api.stripe.com:443; sleep 1; done');
  await expect(view.getByRole('button', { name: /^stack-client-1, .*, Nothing listens on port 9000$/ })).toContainText('Nothing listens on port 9000');
  await expect(view.getByRole('button', { name: 'mailer' })).toContainText('Nothing here listens on port 25');
  const host = view.getByText('Port 443 needs cauldron-bridge');
  await expect(host).toBeVisible();
  await host.getByRole('button', { name: 'Turn On' }).click();
  expect(await workbench.done()).toContainEqual({ action: 'bridge', on: true });
});

test('rests when nothing happens', async ({ workbench }) => {
  const view = await workbench.open('map', {});
  await expect(view.getByText('3 containers')).toBeVisible();
  const frame = workbench.page.frames().find((each) => each.url().includes('view.html'))!;
  const drawn = () =>
    frame.evaluate(async () => {
      let clears = 0;
      const { clear } = WebGL2RenderingContext.prototype;
      WebGL2RenderingContext.prototype.clear = function (mask) {
        clears++;
        clear.call(this, mask);
      };
      await new Promise((resolve) => setTimeout(resolve, 2000));
      WebGL2RenderingContext.prototype.clear = clear;
      return clears;
    });
  // One for each line of the machine, and not sixty per second. The database has a health check every ten seconds, and
  // for a moment that is something that happens.
  await expect(async () => expect(await drawn()).toBeLessThan(16)).toPass({ timeout: 20_000 });
});

test('a container that has failed stays until it is removed', async ({ workbench }) => {
  const view = await workbench.open('map', {});
  await expect(view.getByText('3 containers')).toBeVisible();
  const id = await runScript(workbench, 'job', 'sleep 1; exit 3');
  await expect(view.getByRole('button', { name: 'job, Running' })).toBeVisible();
  await expect(view.getByRole('button', { name: 'job, Exited with an error' })).toBeVisible();
  await workbench.page.evaluate((id) => docker.containers.remove(id), id);
  await expect(view.getByRole('button', { name: /^job/ })).toHaveCount(0);
});

test('moves with the mouse and the keyboard, and finds the way back', async ({ workbench }) => {
  const view = await workbench.open('map', {});
  const { mouse, keyboard } = workbench.page;
  await expect(view.getByText('3 containers')).toBeVisible();
  const client = view.getByRole('button', { name: 'stack-client-1' });
  // It moves for a moment. Two pictures that are the same mean that it has arrived.
  const settled = async () => {
    let last = '';
    await expect(async () => {
      const now = JSON.stringify(await client.boundingBox());
      const before = last;
      last = now;
      expect(now).toBe(before);
    }).toPass({ intervals: [150] });
    const { x, y, width, height } = JSON.parse(last);
    return { x: Math.round(x + width / 2), y: Math.round(y + height / 2), width };
  };
  const reset = view.getByRole('button', { name: 'Show All' });
  const first = await settled();
  await expect(reset).toHaveCount(0);

  const { x, y } = (await view.getByRole('heading', { name: 'Live Network' }).boundingBox())!;
  const ground = { x: x + 300, y: y + 600 };
  await mouse.move(ground.x, ground.y);
  await mouse.down();
  await mouse.move(ground.x + 120, ground.y - 80, { steps: 5 });
  await mouse.up();
  const moved = await settled();
  expect([moved.x - first.x, moved.y - first.y]).toEqual([120, -80]);
  // Chromium divides the steps of the wheel by the density of the display.
  await mouse.wheel(100, 60);
  const scrolled = await settled();
  expect((scrolled.x - moved.x) / (scrolled.y - moved.y)).toBeCloseTo(100 / 60, 1);
  expect(scrolled.x).toBeLessThan(moved.x);
  await reset.click();
  expect(await settled()).toEqual(first);
  await expect(reset).toHaveCount(0);

  // Pinching keeps what is below the fingers in its place.
  await mouse.move(first.x, first.y);
  await keyboard.down('Control');
  await mouse.wheel(0, -40);
  await keyboard.up('Control');
  const larger = await settled();
  expect(larger.width).toBeGreaterThan(first.width * 1.1);
  expect(Math.hypot(larger.x - first.x, larger.y - first.y)).toBeLessThan(2);

  await client.focus();
  await keyboard.press('ArrowRight');
  // Both are rounded.
  expect(Math.abs((await settled()).x - larger.x + 60)).toBeLessThanOrEqual(1);
  await keyboard.press('0');
  expect(await settled()).toEqual(first);
});

test('draws again after the graphics card was reset', async ({ workbench }) => {
  const view = await workbench.open('map', {});
  await expect(view.getByText('3 containers')).toBeVisible();
  const canvas = view.locator('canvas');
  const isLost = () => canvas.evaluate((canvas: HTMLCanvasElement) => canvas.getContext('webgl2')!.isContextLost());
  expect(await isLost()).toBe(false);
  await canvas.evaluate((canvas: HTMLCanvasElement) => {
    canvas.dataset.old = '';
    canvas.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext();
  });
  await expect(view.locator('canvas:not([data-old])')).toBeVisible();
  await expect.poll(isLost).toBe(false);
  await expect(view.getByRole('button', { name: 'stack-client-1' })).toBeVisible();
});

/** Runs in the page: the first ones that want the graphics card do not get it. */
function refuse(count: number) {
  const { getContext } = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: []) {
    return kind === 'webgl2' && count-- > 0 ? null : getContext.call(this, kind as '2d', ...rest);
  } as typeof getContext;
}

test('waits for the graphics card if it does not get it at once', async ({ workbench }) => {
  await workbench.page.addInitScript(refuse, 3);
  const view = await workbench.open('map', {});
  await expect(view.getByRole('button', { name: 'stack-client-1' })).toBeVisible();
});

test('says it when the browser cannot draw it, and tries again', async ({ workbench }) => {
  // It gives up after the sixth one.
  await workbench.page.addInitScript(refuse, 6);
  const view = await workbench.open('map', {});
  await expect(view.getByRole('heading', { name: 'No graphics card' })).toBeVisible();
  await expect(view.getByText('could not get the graphics card')).toBeVisible();
  await view.getByRole('button', { name: 'Try Again' }).click();
  await expect(view.getByRole('button', { name: 'stack-client-1' })).toBeVisible();
});

test('leads to the list when the browser cannot draw', async ({ workbench }) => {
  await workbench.page.addInitScript(refuse, 1e9);
  const view = await workbench.open('map', {});
  await view.getByRole('button', { name: 'Show Containers' }).click();
  expect(await workbench.opened('containers')).toEqual({});
});

test('tells what to do when nothing runs', async ({ workbench }) => {
  const view = await workbench.open('map', {}, { run: 'none' });
  await expect(view.getByRole('heading', { name: 'Nothing running' })).toBeVisible();
  await view.getByRole('button', { name: 'Run…' }).click();
  expect(await workbench.opened('run')).toBeTruthy();
});

test('shows how far a project is before its first container runs', async ({ workbench }) => {
  const view = await workbench.open('map', {}, { run: '' });
  await expect(view.getByRole('heading', { name: 'Nothing running' })).toBeVisible();
  await workbench.page.evaluate(async () => {
    await docker.volumes.create({ Name: 'hello' });
    await cauldron.files.write({ volume: 'hello' }, '/compose.yaml', new TextEncoder().encode('services:\n  web:\n    image: nginx:alpine-slim\n'));
    void (async () => {
      for await (const _ of await cauldron.projects.up({ volume: 'hello', folder: '/' }, { detach: true }));
    })();
  });
  const strip = view.getByRole('region', { name: 'Starting hello' });
  await expect(strip).toContainText('Pulling nginx:alpine-slim');
  await expect(view.getByRole('button', { name: 'hello-web-1' })).toBeVisible({ timeout: 20_000 });
  await expect(strip).toHaveCount(0);
});
