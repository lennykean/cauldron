// Folders of the PC as a real browser gives them to a page. What belongs into a copy is tested in
// src/model/folder.

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import type { Contents } from '../src/model/folder/folder.ts';
import { expect, test as base } from './workbench.ts';

interface Copy {
  name: string;
  archive: string;
  left: string[];
  missing: Contents['missing'];
  /** Milliseconds for finding the files, and for reading them. */
  times: [number, number];
}

const test = base.extend<{ folder: string; copied: { page: Page; next(): Promise<Copy> } }>({
  folder: async ({}, use) => {
    const parent = await mkdtemp(join(tmpdir(), 'cauldron-copy-'));
    await mkdir(join(parent, 'shop'));
    await use(join(parent, 'shop'));
    await rm(parent, { recursive: true });
  },
  /** A page where somebody can choose a folder, or drop one. */
  copied: async ({ profile }, use) => {
    const page = await profile.newPage();
    await page.route('**/folder.html', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><input type="file" webkitdirectory>' }));
    await page.goto(new URL('folder.html', process.env.WORKBENCH).href);
    await page.evaluate(async () => {
      const [folders, archives] = ['/src/model/folder/folder.ts', '/src/model/folder/archive.ts'];
      const { chosenFolder, droppedFolder, contentsOf } = (await import(folders!)) as typeof import('../src/model/folder/folder.ts');
      const { archiveOf, sizeOf } = (await import(archives!)) as typeof import('../src/model/folder/archive.ts');
      const copy = async (folder: ReturnType<typeof chosenFolder>): Promise<Copy> => {
        const start = performance.now();
        const { name, items, left, missing } = await contentsOf(folder!);
        const found = performance.now();
        const data = new Uint8Array(await new Response(archiveOf(items) as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer());
        const times: Copy['times'] = [found - start, performance.now() - found];
        if (data.length !== sizeOf(items)) throw new Error(`${data.length} bytes instead of ${sizeOf(items)}`);
        return { name, archive: data.toBase64(), left: left.map(({ path, reason }) => `${path}: ${reason}`), missing, times };
      };
      const wanted = window as unknown as { copy: Promise<Copy> };
      document.querySelector('input')!.addEventListener('change', ({ target }) => (wanted.copy = copy(chosenFolder((target as HTMLInputElement).files!))));
      document.addEventListener('dragover', (event) => event.preventDefault());
      document.addEventListener('drop', (event) => {
        event.preventDefault();
        wanted.copy = copy(droppedFolder(event.dataTransfer!.items));
      });
    });
    const next = async () => {
      await page.waitForFunction(() => 'copy' in window);
      return page.evaluate(async () => {
        const wanted = window as unknown as { copy?: Promise<Copy> };
        const copy = await wanted.copy!;
        delete wanted.copy;
        return copy;
      });
    };
    await use({ page, next });
    await page.close();
  },
});

declare global {
  interface Uint8Array {
    toBase64(): string;
  }
}

async function fill(folder: string, files: Record<string, string>): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), text, { mode: text.startsWith('#!') ? 0o755 : 0o644 });
  }
}

const choose = (page: Page, folder: string) => page.locator('input').setInputFiles(folder);

async function drop(page: Page, folder: string): Promise<void> {
  const session = await page.context().newCDPSession(page);
  for (const type of ['dragEnter', 'dragOver', 'drop'] as const) await session.send('Input.dispatchDragEvent', { type, x: 300, y: 300, data: { items: [], files: [folder], dragOperationsMask: 1 } });
  await session.detach();
}

/** Without the settings of whoever runs the test. */
const git = (folder: string, ...args: string[]) => execFileSync('git', args, { cwd: folder, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).toString();

/** Where the files of the archive are then. */
async function unpack({ archive }: Copy, folder: string): Promise<string> {
  const copy = join(folder, '../copy');
  await rm(copy, { recursive: true, force: true });
  await mkdir(copy);
  execFileSync('tar', ['-xpf', '-'], { cwd: copy, input: Buffer.from(archive, 'base64') });
  return copy;
}

test('a folder that is chosen, and the same one dropped', async ({ folder, copied }) => {
  await fill(folder, { '.gitignore': 'dist/\nnode_modules/\n', '.env': 'KEY=1\n', 'run.sh': '#!/bin/sh\necho run\n', 'src/a b/ü.ts': 'export {};\n', 'dist/app.js': 'x', 'node_modules/left-pad/index.js': 'x' });
  await symlink('run.sh', join(folder, 'link.sh'));
  await symlink('/usr', join(folder, 'folder-link'));
  git(folder, 'init', '--quiet', '--initial-branch=main');
  git(folder, 'add', '.');
  git(folder, '-c', 'user.name=A', '-c', 'user.email=a@example.com', 'commit', '--quiet', '-m', 'First');
  // Then the folders of the references are empty.
  git(folder, 'gc', '--quiet');

  for (const give of [choose, drop]) {
    await give(copied.page, folder);
    const copy = await copied.next();
    expect(copy.name).toBe('shop');
    expect(copy.left).toEqual(['dist: ignored', 'node_modules: forThisPc']);
    expect(copy.missing).toEqual([]);
    const there = await unpack(copy, folder);
    expect(git(there, 'log', '--format=%s %D')).toBe('First HEAD -> main\n');
    // Only links are different, and Git brings them back.
    expect(git(there, 'status', '--short')).toBe(' T folder-link\n T link.sh\n');
    git(there, 'checkout-index', '--force', '--', 'link.sh', 'folder-link');
    expect(git(there, 'status', '--short')).toBe('');
    expect(execFileSync('sh', ['-c', './run.sh && ./link.sh && cat .env'], { cwd: there }).toString()).toBe('run\nrun\nKEY=1\n');
  }
});

test('tells which folders the dialog has left out', async ({ folder, copied }) => {
  await fill(folder, { '.gitignore': 'node_modules/\n', 'packages/api/index.js': '', 'packages/api/lib/a.js': '', 'packages/web/index.js': '' });
  // Of so many links, Chromium finds one before the folder.
  await mkdir(join(folder, 'node_modules/@shop'), { recursive: true });
  for (let i = 0; i < 40; i++) await symlink('../../packages/api', join(folder, `node_modules/@shop/api-${i}`));
  for (let i = 0; i < 40; i++) await symlink('packages/api', join(folder, `api-${i}`));
  git(folder, 'init', '--quiet');
  git(folder, 'add', 'packages', '.gitignore');
  await choose(copied.page, folder);
  expect((await copied.next()).missing).toEqual([{ path: 'packages/api', files: 2 }]);
  await drop(copied.page, folder);
  expect((await copied.next()).missing).toEqual([]);
});

test('thousands of files', async ({ folder, copied }) => {
  test.setTimeout(120_000);
  const names = Array.from({ length: 6000 }, (_, i) => `src/part-${i % 60}/module-${i}.ts`);
  await fill(folder, Object.fromEntries(names.map((name, i) => [name, `export const value = ${i};\n`.repeat(1 + (i % 300))])));
  await fill(folder, Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [`node_modules/package-${i % 300}/lib/${i}.js`, 'x'])));
  for (const give of [choose, drop]) {
    await give(copied.page, folder);
    const copy = await copied.next();
    const files = execFileSync('tar', ['-tf', '-'], { input: Buffer.from(copy.archive, 'base64'), maxBuffer: 1e8 }).toString().split('\n').filter((name) => name && !name.endsWith('/'));
    expect(files.sort()).toEqual(names.toSorted());
    expect(copy.left).toEqual(['node_modules: forThisPc']);
    const [found, read] = copy.times;
    console.log(`${give.name}: ${Math.round(found)} ms to find ${files.length} files, ${Math.round(read)} ms to read ${Math.round((copy.archive.length * 0.75) / 1e6)} MB`);
    // It takes 5 seconds on a PC with nothing else to do, and 30 on one that builds everything at the same time.
    expect(found + read).toBeLessThan(60_000);
  }
});
