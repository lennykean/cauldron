// Review the Docker Awesome Compose projects linked from Containers, each in a fresh browser.
// Requires GitHub access. The community story runs the local Gitea project.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/gallery.ts                         gitea, wordpress and pgadmin
//   node tests/story/gallery.ts gitea pgadmin           only these two
//   node tests/story/gallery.ts --out FOLDER            screenshots
//   node tests/story/gallery.ts --page FOLDER           another build of the page
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { loadavg } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf } from './containers.ts';
import { listOn } from './list.ts';
import type { Editor } from './story.ts';

const git = 'https://github.com/docker/awesome-compose';
const examples = [
  { title: 'Gitea', database: 'PostgreSQL', folder: 'gitea-postgres', services: { gitea: 'gitea/gitea', db: 'postgres' } },
  { title: 'WordPress', database: 'MariaDB', folder: 'wordpress-mysql', services: { wordpress: 'wordpress', db: 'mariadb' } },
  { title: 'pgAdmin', database: 'PostgreSQL', folder: 'postgresql-pgadmin', services: { pgadmin: 'dpage/pgadmin4', postgres: 'postgres' } },
];

const { values: options, positionals } = parseArgs({ options: { out: { type: 'string' }, page: { type: 'string' } }, allowPositionals: true });
const selected = positionals.length ? positionals.map((name) => {
  const example = examples.find(({ title }) => title.toLowerCase() === name.toLowerCase());
  if (!example) throw new Error(`Unknown example "${name}". Choose gitea, wordpress or pgadmin.`);
  return example;
}) : examples;
const out = options.out ?? join(cacheFolder, 'story', 'gallery');
mkdirSync(out, { recursive: true });
console.log(`load ${loadavg()[0]?.toFixed(0)}`);

for (const example of selected) {
  const name = example.title.toLowerCase();
  let editor: Editor | undefined;
  const fail = (error: unknown) => {
    process.exitCode = 1;
    console.error(`${name} failed: ${error instanceof Error ? error.message : error}`);
  };
  try {
    editor = await openPage({ address: '', folder: options.page });
    await review(editor, example);
    await editor.screenshot(join(out, `${name}.png`));
    console.log(`${name} ok: ${example.folder}/compose.yaml, ${Object.keys(example.services).join(' and ')} reviewed before Run`);
  } catch (error) {
    fail(error);
    if (editor) await editor.screenshot(join(out, `${name}-failed.png`)).catch(fail);
  } finally {
    if (editor) await editor.close().catch(fail);
  }
}

async function review(editor: Editor, { title, folder, services }: typeof examples[number]): Promise<void> {
  const { press } = listOn(editor.page);
  const view = await editor.webview('containers', 30_000);
  await press(view, 'Examples');
  const list = 'ul[aria-label="Compose examples"]';
  await view.waitForSelector(list, { visible: true });
  const rows = await view.$$eval(`${list} > li`, (items) => items.map((item) => ({
    title: item.querySelector('strong')?.innerText,
    database: item.querySelector('span')?.innerText,
    source: item.querySelector('a')?.href,
    link: item.querySelector('a')?.getAttribute('aria-label'),
    review: item.querySelector('button')?.getAttribute('aria-label'),
  })));
  assert.equal(rows.length, examples.length);
  for (const { title, database, folder } of examples) {
    const row = rows.find((row) => row.title === title);
    assert.deepEqual(row, { title, database, source: `${git}/blob/master/${folder}/compose.yaml`, link: `${title} source`, review: `Review ${title}` });
  }
  await editor.screenshot(join(out, `${title.toLowerCase()}-examples.png`));
  await press(view, `Review ${title}`);
  const table = 'form[aria-label="A Compose file"] [role="table"][aria-label="Containers"]';
  await view.waitForSelector(`${table}, [role="alert"]`, { visible: true, timeout: 180_000 });
  const error = await view.$('[role="alert"]');
  if (error) throw new Error(await error.evaluate((element) => element.textContent ?? 'Review failed'));
  // These links follow master. A new tag should still name the same image.
  const shown = await view.$$eval(`${table} [role="row"]:has([role="cell"])`, (rows) => rows.map((row) => {
    const [, name, image] = row.querySelectorAll<HTMLElement>('[role="cell"]');
    return [name.innerText, image.innerText.split(':')[0]];
  }));
  assert.equal(shown.length, Object.keys(services).length);
  assert.deepEqual(Object.fromEntries(shown), services);
  await view.waitForSelector('form[aria-label="A Compose file"] button[type="submit"]:enabled', { visible: true });

  // All three links clone the same repository. Check the folder the engine selected as well as the visible plan.
  const { cauldron } = await engineOf(editor.page);
  const projects = await until('the clone to finish', async () => {
    const all = await cauldron.environments.list();
    return all.some(({ operation }) => operation?.ended === null) ? undefined : all;
  });
  assert.equal(projects.length, 1);
  const [project] = projects;
  assert.deepEqual(project.source, { git, branch: 'master', path: folder });
  assert.equal(project.configuration, 'compose.yaml');
  assert.equal(project.runsOnly, true);
  assert.equal(project.state, null, 'Review started a service before Run');
}
