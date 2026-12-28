// What takes the place of Node's modules in the page does the same as Node, as far as Git's extension can tell.

import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { EDITOR } from '../src/edit.ts';
import { setEnvironment } from '../src/environment.ts';
import { spawn } from '../src/node/child_process.ts';
import { cp, exists, promises as fs } from '../src/node/fs.ts';
import { variablesFor } from '../src/variables.ts';
import { thisComputer } from './this-computer.ts';

let home: string;
let folder: string;
/** What happens when Git starts an editor. */
let edit: (path: string) => Promise<unknown>;

before(async () => {
  const environment = await thisComputer({ edit: (path) => edit(path) });
  setEnvironment(environment);
  home = environment.home;
  folder = await realpath(await mkdtemp(join(tmpdir(), 'cauldron-git-node-')));
});

after(() => Promise.all([home, folder].map((path) => rm(path, { recursive: true, force: true }))));

describe('programs', () => {
  it('get input and give output, in the order of Node', async () => {
    const child = spawn('sh', ['-c', 'cat; echo wrong >&2; exit 3']);
    const said: string[] = [];
    child.stdout!.on('data', (data) => said.push(`out ${data}`)).on('close', () => said.push('out closed'));
    child.stderr!.on('data', (data) => said.push(`err ${data}`));
    child.on('exit', (code) => said.push(`exit ${code}`));
    child.stdin!.end('hello');
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 3);
    assert.equal(child.exitCode, 3);
    assert.deepEqual([...said].sort(), ['err wrong\n', 'exit 3', 'out closed', 'out hello']);
    assert.ok(said.indexOf('out hello') < said.indexOf('out closed'));
  });

  it('end although nobody reads what they say', async () => {
    const child = spawn('sh', ['-c', 'yes | head -c 5000000; echo done >&2'], { stdio: ['ignore', 'ignore', 'pipe'] });
    assert.equal(child.stdin, null);
    assert.equal(child.stdout, null);
    assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0);
  });

  it('that do not exist are an error with its code', async () => {
    const error = await new Promise<NodeJS.ErrnoException>((resolve) => spawn('no-such-program').on('error', resolve));
    assert.equal(error.code, 'ENOENT');
  });

  it('can be ended', async () => {
    const child = spawn('sleep', ['60']);
    setTimeout(() => child.kill(), 50);
    assert.equal(await new Promise((resolve) => child.on('exit', (_code, signal) => resolve(signal))), 'SIGTERM');
    assert.equal(child.killed, true);
    assert.equal(child.kill(), false);
  });
});

describe('the editor of a message', () => {
  /** Commits as VS Code does if somebody has written no message. */
  async function commit(): Promise<{ code: number; stderr: string }> {
    const child = spawn('git', ['commit', '--allow-empty'], { cwd: folder, env: { ...process.env, HOME: home, GIT_EDITOR: '"/dist/git-editor.sh"' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr!.on('data', (data) => (stderr += data));
    return { code: await new Promise((resolve) => child.on('close', resolve)), stderr };
  }

  it('is a tab, and Git waits until it is closed', async () => {
    await new Promise((resolve) => spawn('git', ['init', '-q', folder]).on('close', resolve));
    let file = '';
    edit = async (path) => {
      file = path;
      assert.match(await readFile(path, 'utf8'), /Please enter the commit message/);
      await writeFile(path, 'Grüße\n');
    };
    assert.deepEqual(await commit(), { code: 0, stderr: '' });
    assert.equal(file, join(folder, '.git/COMMIT_EDITMSG'));
    assert.match(await readFile(join(folder, '.git/logs/HEAD'), 'utf8'), /Grüße\n$/);
  });

  it('without a message, there is no commit', async () => {
    edit = async () => {};
    const { code, stderr } = await commit();
    assert.equal(code, 1);
    assert.match(stderr, /^Aborting commit due to empty commit message/);
  });

  it('that cannot open ends the command', async (t) => {
    t.mock.method(console, 'error', () => {});
    edit = async () => { throw new Error('no window'); };
    const { code, stderr } = await commit();
    assert.equal(code, 1);
    assert.match(stderr, /there was a problem with the editor/);
  });
});

describe('files', () => {
  const code = (problem: string) => ({ code: problem });

  it('are read, written and removed', async () => {
    const path = join(folder, 'grüße.txt');
    await fs.writeFile(path, 'Grüße 🎄');
    assert.equal(await fs.readFile(path, 'utf8'), 'Grüße 🎄');
    assert.equal(await fs.readFile(path, { encoding: 'utf8' }), 'Grüße 🎄');
    assert.ok(Buffer.isBuffer(await fs.readFile(path)));
    await chmod(path, 0o640);
    const stats = await fs.stat(path);
    assert.deepEqual([stats.size, stats.isFile(), stats.isDirectory(), stats.mode & 0o777], [12, true, false, 0o640]);
    await fs.unlink(path);
    await assert.rejects(fs.stat(path), code('ENOENT'));
    await assert.rejects(fs.readFile(path), code('ENOENT'));
    await assert.rejects(fs.rm(path), code('ENOENT'));
    await fs.rm(path, { force: true });
    assert.equal(await new Promise((resolve) => exists(path, resolve)), false);
  });

  it('are in folders', async () => {
    const top = join(folder, 'top');
    await assert.rejects(fs.mkdir(join(top, 'in')), code('ENOENT'));
    await fs.mkdir(join(top, 'in'), { recursive: true });
    await assert.rejects(fs.mkdir(top), code('EEXIST'));
    await writeFile(join(top, 'file'), '');
    assert.deepEqual((await fs.readdir(top)).sort(), ['file', 'in']);
    const entries = (await fs.readdir(top, { withFileTypes: true })) as { name: string; isDirectory(): boolean }[];
    assert.deepEqual(entries.filter((entry) => entry.isDirectory()).map(({ name }) => name), ['in']);
    await assert.rejects(fs.readdir(join(top, 'none')), code('ENOENT'));
    await cp(top, join(folder, 'copy'));
    assert.deepEqual((await fs.readdir(join(folder, 'copy'))).sort(), ['file', 'in']);
    assert.match(await fs.mkdtemp(join(folder, 'new-')), /new-\w{6}$/);
  });

  it('can be behind links', async () => {
    await mkdir(join(folder, 'real/deep'), { recursive: true });
    await symlink('real', join(folder, 'link'));
    await fs.symlink('nowhere', join(folder, 'broken'));
    assert.equal(await fs.realpath(join(folder, 'link/deep')), join(folder, 'real/deep'));
    assert.equal(await fs.realpath(join(folder, 'real/deep')), join(folder, 'real/deep'));
    assert.equal((await fs.stat(join(folder, 'link'))).isDirectory(), true);
    assert.equal((await fs.lstat(join(folder, 'link'))).isSymbolicLink(), true);
    await assert.rejects(fs.stat(join(folder, 'broken')), code('ENOENT'));
    await assert.rejects(fs.realpath(join(folder, 'none')), code('ENOENT'));
  });
});

describe('variables', () => {
  const own = { PATH: '/bin', HOME: '/root', LANG: 'C.UTF-8' };

  it('are only those that differ from the container’s own', () => {
    assert.deepEqual(variablesFor({ ...own, LANG: 'en_US.UTF-8', VSCODE_GIT_COMMAND: 'status', ELECTRON_RUN_AS_NODE: '1', GIT_PAGER: 'cat' }, own), { LANG: 'en_US.UTF-8', GIT_PAGER: 'cat' });
  });

  it('lead questions to the programs in the container', () => {
    assert.deepEqual(variablesFor({ ...own, GIT_ASKPASS: '/dist/askpass.sh', GIT_EDITOR: '"/dist/git-editor.sh"' }, own), {
      GIT_ASKPASS: '/opt/cauldron/libexec/askpass',
      GIT_EDITOR: EDITOR,
    });
  });

  it('let nobody ask when Git fetches on its own', () => {
    assert.deepEqual(variablesFor({ ...own, GIT_ASKPASS: '/dist/askpass-empty.sh', VSCODE_GIT_FETCH_SILENT: 'true' }, own), { GIT_ASKPASS: '', SSH_ASKPASS: '', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: '0' });
  });
});
