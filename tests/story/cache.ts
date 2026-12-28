// Somebody makes the container of a project again. What its tools have built is still there, so they are as fast as
// before. Then the space runs low, and it goes with one click while the project runs.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/cache.ts --out FOLDER
//   CAULDRON_CHROME="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" node tests/story/cache.ts
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, finished, run } from './containers.ts';
import { viewOf } from './views.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'cache') } } });
mkdirSync(options.out, { recursive: true });
const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

const GO = 'package main\n\nimport "fmt"\n\nfunc main() { fmt.Println("hello") }\n';

const editor = await openPage({ address: '' });
const { page } = editor;
await page.setViewport({ width: 1385, height: 800 });
const engine = await engineOf(page);
const { docker, cauldron } = engine;
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
let code = 0;
try {
  await staysFast();
  await belongsToWhoeverWorksThere();
  await goesWithOneClick();
  await beginsAnew();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function project(name: string, files: Record<string, string>): Promise<void> {
  await docker.volumes.create({ Name: name });
  for (const [path, text] of Object.entries(files)) {
    if (path.includes('/')) await cauldron.files.createFolder({ volume: name }, `/${path.slice(0, path.lastIndexOf('/'))}`);
    await cauldron.files.write({ volume: name }, `/${path}`, new TextEncoder().encode(text));
  }
  await finished(cauldron.environments.create({ from: { volume: name } }));
}

/** In seconds. */
async function builds(): Promise<number> {
  const began = performance.now();
  await run(engine, 'shop-dev', 'cd /workspaces/shop && go build -o /tmp/shop .');
  return (performance.now() - began) / 1000;
}

async function sizeOfCache(): Promise<number> {
  return (await cauldron.kept()).things.find(({ id }) => id === 'shop_dev.cache')!.size!;
}

async function staysFast(): Promise<void> {
  await project('shop', { '.cauldron': 'dev:\n  image: golang:alpine\n', 'go.mod': 'module shop\n', 'main.go': GO });
  const first = await builds();
  const again = await builds();
  const { Id } = await docker.containers.inspect('shop-dev');
  await finished(cauldron.environments.rebuild('shop'));
  assert.notEqual((await docker.containers.inspect('shop-dev')).Id, Id, 'it is the same container');
  const after = await builds();
  say(`the first build takes ${first.toFixed(1)} s, the next one ${again.toFixed(1)} s, and the first one of a new container ${after.toFixed(1)} s. ${Math.round((await sizeOfCache()) / 1e6)} MB are kept`);
  assert.ok(after < first / 3, 'the new container begins at zero');
}

/** Its image has no such folder. */
async function belongsToWhoeverWorksThere(): Promise<void> {
  await project('team', { '.devcontainer/devcontainer.json': '{ "image": "node:24-alpine", "remoteUser": "node" }' });
  const owner = () => run(engine, 'team-dev', 'id -un; stat -c %U ~/.cache; echo kept >> ~/.cache/one; cat ~/.cache/one');
  assert.equal(await owner(), 'node\nnode\nkept\n');
  await finished(cauldron.environments.rebuild('team'));
  assert.equal(await owner(), 'node\nnode\nkept\nkept\n');
  await finished(cauldron.environments.rm('team'));
  const left = (await docker.volumes.list()).map(({ Name }) => Name);
  assert.ok(left.includes('team') && !left.includes('team_dev.cache'), left.join());
  say('it belongs to the user of the container, and goes with the project');
}

async function goesWithOneClick(): Promise<void> {
  await editor.command('cauldron.showSpace');
  const space = await viewOf(page, 'space', 'shop cache');
  const text = () => space.evaluate(() => [...document.querySelectorAll<HTMLElement>('[role=row]')].find((it) => it.innerText.startsWith('shop cache'))?.innerText.replace(/\s+/g, ' '));
  say(`Space says: ${await text()}`);
  // Only the tooltip says how it comes back.
  const tips = await space.evaluate(() => [...document.querySelectorAll<HTMLElement>('[role=row]')].find((it) => it.innerText.startsWith('shop cache'))!.querySelector<HTMLElement>('[data-tip*="again"]')?.dataset.tip);
  assert.match(tips ?? '', /Created again when needed/);
  // The project uses it now, so it is not ticked together with the others.
  const tick = (await space.waitForSelector('[aria-label="shop cache"]', { timeout: 10_000 }))!;
  assert.equal(await tick.evaluate((it) => (it as HTMLInputElement).checked), false);
  for (const one of await space.$$('[role=row] input[type=checkbox]:checked')) await one.click();
  await tick.click();
  await picture('space');
  await (await space.waitForSelector('::-p-xpath(//button[starts-with(., "Remove ")])', { timeout: 10_000 }))!.click();
  const end = await until('the end', () => space.$$eval('header [role=status]', (all) => all.map((it) => (it as HTMLElement).innerText).find((text) => /freed|still there/.test(text))), 60_000);
  say(`after "Remove": ${end}`);
  await picture('freed');
  assert.match(end, /\d\d+(\.\d)? MB.* freed/);
  // The volume keeps a little for itself, and the page does not offer to free that.
  assert.ok((await sizeOfCache()) < 5e6);
  assert.equal(await text(), undefined);
  say(`the same container builds again, in ${(await builds()).toFixed(1)} s`);
}

async function beginsAnew(): Promise<void> {
  await finished(cauldron.environments.rebuild('shop', { noCache: true }));
  assert.equal(await run(engine, 'shop-dev', 'ls -A ~/.cache'), '');
  await builds();
  say('a rebuild without a cache begins with an empty one');
}
