import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ApiError, type Login, type NewLogin } from '@cauldron/api-client';
import type { DialogAnswer, DialogContent } from '../src/dialog.ts';
import { manage } from '../src/manage.ts';
import { plain } from '../src/marks.ts';

const shop = { project: { id: 'p1', name: 'shop' }, at: null, mayWrite: false, gives: true, since: 0, used: null };
const login = (more: Partial<Login>): Login => ({ id: 'l1', kind: 'git', site: 'git.test', repository: null, name: 'ada', key: null, isSecret: true, value: null, created: 0, createdBy: null, permissions: [], used: null, ...more });

let kept: Login[];
let onHost: Map<string, 'file' | 'directory'>;
let done: unknown[];
let shown: DialogContent[];
let answers: ((content: DialogContent) => DialogAnswer)[];

const press = (button: string, values: Record<string, string> = {}, files?: Record<string, File[]>) => void answers.push(() => ({ button, values, files }));
const said = () => shown.map(({ title, text = [], problem }) => plain([title, ...text, problem ?? ''].join(' | ')));
const run = (task: Parameters<typeof manage>[1]) =>
  manage(
    {
      ask: (content) => {
        shown.push(content);
        const answer = answers.shift();
        if (!answer) throw new Error(`Nobody answers "${plain(content.title)}" (${content.problem})`);
        return new Promise((resolve) => {
          const said = answer(content);
          if (said.button !== 'pasted') resolve(said);
        });
      },
      close: () => {},
    },
    task,
    {
      logins: {
        list: async () => ({ logins: kept, lock: 'none', protection: null, refusals: [] }),
        add: async (login: NewLogin) => {
          if (login.name === '1A') throw new Error('"1A" is not the name of a variable');
          done.push(['add', login]);
          return kept[0]!;
        },
        addVariables: async (text) => (done.push(['variables', text]), []),
        remove: async (id) => void done.push(['remove', id]),
      },
      files: {
        write: async (_place, path) => void done.push(['write', path]),
        createFolder: async () => {},
        stat: async (_place, path) => {
          const type = onHost.get(path);
          if (!type) throw new ApiError(404, 'There is nothing');
          return { name: '', type, size: 1, mode: 0, user: 0, group: 0, modified: 0 };
        },
        remove: async (_place, path) => void done.push(['delete', path]),
      } as Parameters<typeof manage>[2]['files'],
    },
  );

beforeEach(() => ([kept, onHost, done, shown, answers] = [[], new Map(), [], [], []]));

test('a login needs a server and a token, and a name where the server wants one', async () => {
  press('add', { kind: 'git', site: '', name: '', secret: 'x' });
  press('add', { kind: 'git', site: 'git.test', name: '', secret: 'x' });
  press('add', { kind: 'git', site: 'git.test', name: 'ada', secret: ' x\n' });
  await run({ task: 'add', kind: 'login' });
  assert.deepEqual(shown.map(({ problem }) => problem), [undefined, 'The server is missing.', 'The user name is missing.']);
  assert.deepEqual(done, [['add', { kind: 'git', site: 'git.test', name: 'ada', secret: 'x' }]]);
});

test('a token for one repository says which one, so that no other gets it', async () => {
  const values = { kind: 'git', site: 'github.com', name: '', secret: 'github_pat_invented' };
  press('add', values);
  press('add', { ...values, repository: 'acme/shop' });
  await run({ task: 'add', kind: 'login' });
  assert.deepEqual(done, [['add', { kind: 'git', site: 'github.com', name: 'x-access-token', secret: 'github_pat_invented', repository: 'acme/shop' }]]);
});

test('nobody replaces a login without seeing who uses it', async () => {
  kept = [login({ permissions: [shop] })];
  press('add', { kind: 'git', site: 'https://git.test/ada', name: 'ada', secret: 'new' });
  press('cancel');
  press('cancel');
  await run({ task: 'add', kind: 'login' });
  assert.match(said()[1]!, /^Replace the login for git\.test as ada\? \| .*The old one is lost\. shop gets the new one/);
  assert.deepEqual(done, []);
});

test('a whole .env is one question, with names and without values', async () => {
  kept = [login({ kind: 'variable', site: null, name: 'B' })];
  const text = 'A=one-8812\nB=two-8812\n';
  answers.push((content) => {
    assert.deepEqual(content.onPaste!('C=3'), { name: 'C', value: '3' });
    assert.equal(content.onPaste!('only a value'), undefined);
    assert.deepEqual(content.onPaste!(text), { name: '' });
    return { button: 'pasted', values: {} };
  });
  press('add');
  await run({ task: 'add', kind: 'variable' });
  assert.match(said()[1]!, /^Add 2 variables \| A and B \| The saved value of B will be overwritten\./);
  assert.equal(shown[1]!.note, 'Existing environment approvals still apply.');
  assert.equal(shown[1]!.buttons[0]!.label, 'Add 2 Variables');
  assert.doesNotMatch(JSON.stringify(shown), /8812/);
  assert.deepEqual(done, [['variables', text]]);
});

test('a variable is a secret, unless somebody says that it is none', async () => {
  press('add', { name: '1A', value: 'x', who: 'asks' });
  press('add', { name: 'EDITOR', value: 'vim', who: 'all' });
  await run({ task: 'add', kind: 'variable' });
  assert.deepEqual(shown[0]!.fields!.map(field => plain(field.label)), ['Name', 'Value', 'Access']);
  assert.equal(shown[0]!.fields!.find(({ name }) => name === 'who')!.choices!.find(({ value }) => value === 'all')!.about!, 'All environments can read the value without approval.');
  assert.equal(shown[1]!.problem, '"1A" is not the name of a variable.');
  assert.deepEqual(done, [['add', { kind: 'variable', name: 'EDITOR', secret: 'vim', isPublic: true }]]);
});

test('a file keeps its name, and replaces another one only after a question', async () => {
  onHost.set('/root/.npmrc', 'file');
  const file = { file: [new File(['x'], '.npmrc')] };
  Object.defineProperty(file.file[0], 'webkitRelativePath', { value: '' });
  press('add', { name: '' });
  press('add', { name: '/etc/passwd' }, file);
  press('add', { name: '' }, file);
  press('replace');
  await run({ task: 'add', kind: 'file' });
  assert.deepEqual(shown.map(({ title, problem }) => plain(problem ?? title)), ['Add file or folder', 'Choose a file or folder.', 'The path has to begin with ~/.', 'Replace ~/.npmrc?']);
  assert.deepEqual(done, [['write', '/root/.npmrc'], ['add', { kind: 'file', name: '~/.npmrc' }]]);
});

test('a new value goes to the same line, with what is allowed there', async () => {
  kept = [login({ repository: 'acme/shop', permissions: [shop] })];
  press('replace', { secret: 'new' });
  await run({ task: 'replace', id: 'l1' });
  assert.match(said()[0]!, /for git\.test .*ada, acme\/shop.*The old one is lost\. shop gets the new one/);
  assert.deepEqual(done, [['add', { kind: 'git', site: 'git.test', name: 'ada', secret: 'new', repository: 'acme/shop' }]]);
});

test('a variable that a program has read stays with it, and both questions say so', async () => {
  kept = [login({ kind: 'variable', site: null, name: 'STRIPE_KEY', permissions: [shop] })];
  press('cancel');
  await run({ task: 'replace', id: 'l1' });
  assert.match(said()[0]!, /^Replace STRIPE_KEY \| shop retains access\./);
  assert.match(shown[0]!.buttons[0]!.tip!, /Running programs keep the old value/);
  press('cancel');
  await run({ task: 'remove', id: 'l1' });
  assert.match(said()[1]!, /^Remove STRIPE_KEY \| Removal is permanent\. Running programs in shop keep the current value\./);
  assert.deepEqual(done, []);
});

test('replacement names each project and warns when all projects have access', async () => {
  const blog = { ...shop, project: { id: 'p2', name: 'blog' } };
  kept = [login({ kind: 'variable', site: null, name: 'EDITOR', permissions: [shop, blog] })];
  press('cancel');
  await run({ task: 'replace', id: 'l1' });
  assert.match(said()[0]!, /shop and blog retain access\./);
  press('add', { name: 'EDITOR', value: 'vim', who: 'all' });
  press('cancel');
  press('cancel');
  await run({ task: 'add', kind: 'variable' });
  assert.match(said()[2]!, /^Replace EDITOR \| All environments can read the new value\./);
  assert.deepEqual(done, []);
});

test('removing says who has it, what goes on elsewhere, and deletes a file as well', async () => {
  kept = [login({ permissions: [shop] }), login({ id: 'l2', kind: 'file', site: null, name: '/root/.npmrc' })];
  onHost.set('/root/.npmrc', 'file');
  press('cancel');
  await run({ task: 'remove', id: 'l1' });
  assert.match(said()[0]!, /Used by shop\..*still works until you delete it at git\.test/);
  assert.deepEqual(done, []);
  press('remove');
  await run({ task: 'remove', id: 'l2' });
  assert.deepEqual(done, [['delete', '/root/.npmrc'], ['remove', 'l2']]);
  press('close');
  await run({ task: 'remove', id: 'gone' });
  assert.match(said().at(-1)!, /^Already removed/);
});
