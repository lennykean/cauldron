// Logins of the person, with the key of the browser and with that of Node.

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createFolder, removeFolders, textIn } from '#connect';
import { Cauldron } from '../../web/cauldron.ts';
import { disconnect } from '../client/support.ts';
import { loginsOf } from './support.ts';

after(async () => {
  await disconnect();
  await removeFolders();
});

const SECRET = 'correct horse battery staple';

test('logins are there again after a restart, and the disk does not show them', async () => {
  const folder = await createFolder();
  const first = await Cauldron.start({ folder });
  await (await loginsOf(first, { canAnswer: true })).add({ kind: 'git', site: 'github.com', name: 'ada', secret: SECRET });
  first.stop();
  const files = await textIn(folder);
  assert.match(files, /wcilogin/);
  assert.ok(!files.includes(SECRET) && !files.includes('github.com'));

  const second = await Cauldron.start({ folder });
  const { logins, lock } = await (await loginsOf(second)).list();
  assert.deepEqual(logins.map(({ name, site }) => [name, site]), [['ada', 'github.com']]);
  assert.equal(lock, 'none');
  second.stop();
});

test('only a connection of the page can answer questions', async () => {
  const cauldron = await Cauldron.start({ folder: await createFolder() });
  const extension = await loginsOf(cauldron);
  assert.deepEqual((await extension.list()).logins, []);
  await assert.rejects(extension.followQuestions(), /Only a person can answer/);
  const page = await loginsOf(cauldron, { canAnswer: true });
  for await (const questions of await page.followQuestions()) {
    assert.deepEqual(questions, []);
    break;
  }
  cauldron.stop();
});
