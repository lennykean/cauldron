// The registry, its package and the containers here are all stand-ins. No agent runs.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { ApiError, type Volume } from '@cauldron/api-client';
import { archiveOf } from '../../../desktop/src/model/folder/archive.ts';
import { findAgent, FOLDER, installAgent } from '../agents/install.ts';
import { AGENTS } from '../agents/kinds.ts';
import type { Clients, Surroundings } from '../place.ts';

const agent = AGENTS[0]!;
const inProject = (container: string): Surroundings => ({ container, env: {}, home: '/root', shell: '/bin/sh', user: 'root' });

test('an interrupted install is not a program', async () => {
  const complete = `${FOLDER}/${agent.id}/1.0.1/${agent.command}`;
  const files = {
    list: async () => ['1.0.1', '1.0.2'].map((name) => ({ name })),
    stat: async (_: unknown, path: string) => (path === complete ? { type: 'file' } : undefined),
  };
  const clients = { cauldron: { files } } as unknown as Clients;
  assert.equal(await findAgent(clients, inProject('shop'), agent), complete);
  files.list = async () => [{ name: '1.0.2' }];
  assert.equal(await findAgent(clients, inProject('shop'), agent), undefined);
});

type Reply = (url: string, answer: Response, signal?: AbortSignal) => Response | Promise<Response>;

async function projects(t: TestContext, reply?: Reply) {
  const packages = new Map<string, Blob>();
  const disk = {
    volume: undefined as Pick<Volume, 'Name' | 'Labels'> | undefined,
    free: 5e9,
    entry: 'file',
  };
  const volumes = {
    inspect: async (name: string) => {
      if (name !== disk.volume?.Name) throw new ApiError(404, 'no such volume');
      return disk.volume;
    },
    create: async (options: Pick<Volume, 'Name' | 'Labels'>) => (disk.volume ??= structuredClone(options)),
  };

  const registry = { version: '1.0.1', downloads: 0, damaged: false, status: 200 };
  const makeArchive = async () => {
    const file = new File(['stand-in ' + registry.version], agent.command, { lastModified: 1_700_000_000_000 });
    const tar = archiveOf([{ path: `package/${agent.command}`, file, isProgram: true }]);
    return gzipSync(new Uint8Array(await new Response(tar as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer()));
  };
  let archive: Awaited<ReturnType<typeof makeArchive>>;
  const tarball = 'https://registry.npmjs.org/test.tgz';
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    const send = (answer: Response) => reply ? reply(url, answer, options?.signal ?? undefined) : answer;
    if (registry.status !== 200) return new Response(null, { status: registry.status });
    if (url.endsWith('/latest')) {
      archive = await makeArchive();
      const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64');
      return send(Response.json({ version: registry.version, dist: { tarball, integrity } }));
    }
    assert.equal(url, tarball);
    registry.downloads++;
    return send(new Response(registry.damaged ? 'broken' : new Uint8Array(archive)));
  });

  const installed = new Map<string, string>();
  const pending = new Map<string, string>();
  const writes: string[] = [];
  const docker = { volumes, containers: { inspect: async () => ({ Image: 'local' }) }, images: { inspect: async () => ({ Architecture: 'arm64' }) } };
  type Place = { container?: string; volume?: string };
  const files = {
    list: async ({ container }: Place, path: string) =>
      container && path === `${FOLDER}/${agent.id}` && installed.has(container) ? [{ name: registry.version }] : [],
    stat: async ({ container }: Place, path: string) => {
      if (container && installed.has(container) && path === `${FOLDER}/${agent.id}/${registry.version}/${agent.command}`) return { type: 'file' };
      if (!container && packages.has(path)) return { type: disk.entry };
      throw new ApiError(404, 'no such file');
    },
    stream: async ({ volume }: Place, path: string) => {
      assert.equal(volume, disk.volume!.Name);
      return packages.get(path)!.stream();
    },
    createFolder: async () => {},
    write: async ({ container, volume }: Place, path: string, stream: ReadableStream<Uint8Array<ArrayBuffer>>) => {
      if (volume) {
        assert.equal(volume, disk.volume!.Name);
        packages.set(path, await new Response(stream).blob());
      } else {
        writes.push(container!);
        pending.set(container!, await new Response(stream).text());
      }
    },
    move: async ({ container }: { container: string }) => {
      assert.ok(pending.has(container), 'a second installer took the same partial file');
      installed.set(container, pending.get(container)!);
      pending.delete(container);
    },
  };
  const clients = { docker, cauldron: { files, machine: async () => ({ space: { free: disk.free } }) } } as unknown as Clients;
  const progress: string[] = [];
  const install = (name: string, place = inProject(name)) => installAgent(clients, place, agent, (text) => progress.push(text));
  const flush = () => navigator.locks.request(`cauldron-agent-downloads ${agent.package({ architecture: 'arm64', isMusl: false }).name}`, () => {});
  return { install, flush, files, packages, disk, volumes, writes, installed, registry, progress };
}

test('projects share a verified download, including when two start together', async (t) => {
  const { install, flush, registry, writes, installed, disk, packages, progress } = await projects(t);
  const [first, second] = await Promise.all([install('shop'), install('shop'), install('blog')]);
  await flush();
  assert.equal(registry.downloads, 1);
  assert.equal(first, second);
  assert.ok(progress.includes('Installation queued'), JSON.stringify(progress));
  assert.deepEqual(writes.sort(), ['blog', 'shop'], 'one installation per project');
  assert.equal(installed.get('shop'), 'stand-in 1.0.1');
  assert.equal(installed.get('blog'), 'stand-in 1.0.1');
  assert.equal(disk.volume?.Name, 'cauldron-agent-downloads');
  assert.equal(packages.size, 1);
});

test('the first project starts before saving the shared archive while the second waits for the lock', async (t) => {
  const { install, files, registry, installed, progress } = await projects(t);
  const save = Promise.withResolvers<void>();
  const write = files.write;
  t.mock.method(files, 'write', async (...args: Parameters<typeof write>) => {
    if (args[0].volume) await save.promise;
    await write(...args);
  });
  const first = await install('shop');
  assert.ok(first.endsWith('/claude'));
  assert.equal(installed.get('shop'), 'stand-in 1.0.1');
  const second = install('blog');
  await setImmediate();
  assert.ok(progress.includes('Installation queued'), JSON.stringify(progress));
  save.resolve();
  await second;
  assert.equal(registry.downloads, 1);
  assert.equal(installed.get('blog'), 'stand-in 1.0.1');
});

test('a damaged or superseded archive is replaced only after a successful install', async (t) => {
  const { install, flush, registry, packages, installed } = await projects(t);
  await install('shop');
  await flush();
  for (const key of packages.keys()) packages.set(key, new Blob(['broken']));
  await install('notes');
  await flush();
  assert.equal(registry.downloads, 2);
  assert.equal(installed.get('notes'), 'stand-in 1.0.1');
  registry.version = '1.0.2';
  registry.damaged = true;
  const kept = [...packages.values()][0];
  await assert.rejects(install('store'), /download .* damaged/);
  assert.equal(installed.has('store'), false);
  assert.equal([...packages.values()][0], kept);
  registry.damaged = false;
  await install('store');
  await flush();
  assert.equal(installed.get('store'), 'stand-in 1.0.2');
  assert.equal(registry.downloads, 4);
  assert.equal(packages.size, 1, 'only the last package is kept');
});

test('a failed first install and removing the saved download both allow a fresh start', async (t) => {
  const { install, flush, files, registry, disk, packages, installed } = await projects(t);
  t.mock.method(files, 'move', () => {
    throw new ApiError(507, 'full disk');
  }, { times: 1 });
  await assert.rejects(install('shop'), /full disk/);
  assert.equal(disk.volume, undefined);
  await install('shop');
  await flush();
  assert.equal(packages.size, 1);
  disk.volume = undefined;
  packages.clear();
  await install('blog');
  await flush();
  assert.equal(registry.downloads, 3);
  assert.equal(packages.size, 1);
  assert.equal(installed.get('shop'), 'stand-in 1.0.1');
  assert.equal(installed.get('blog'), 'stand-in 1.0.1');
});

test('a volume with the same name or a folder in place of the download is left alone', async (t) => {
  const { install, flush, registry, disk, packages, volumes } = await projects(t);
  await install('shop');
  await flush();
  const create = t.mock.method(volumes, 'create');
  const note = t.mock.method(console, 'info', () => {});
  const kept = [...packages.values()][0];
  assert.ok(disk.volume, 'the first install saves the download before the volume changes hands');
  const labels = disk.volume.Labels;
  disk.volume.Labels = { purpose: 'personal files' };
  await install('blog');
  await flush();
  assert.equal(registry.downloads, 2);
  assert.equal([...packages.values()][0], kept);
  disk.volume.Labels = { ...labels, 'cauldron.project': 'mine' };
  await install('books');
  await flush();
  assert.equal(registry.downloads, 3);
  assert.equal([...packages.values()][0], kept);
  disk.volume.Labels = labels;
  disk.entry = 'directory';
  await install('notes');
  await flush();
  assert.equal([...packages.values()][0], kept);
  assert.equal(create.mock.callCount(), 0, 'do not try to create a volume that already exists');
  assert.equal(note.mock.callCount(), 3, 'explain every skipped copy');
  const reasons = note.mock.calls.map(({ arguments: args }) => args.join(' '));
  assert.match(reasons[0]!, /did not save.*volume.*another use/i);
  assert.match(reasons[1]!, /did not save.*volume.*another use/i);
  assert.match(reasons[2]!, /did not save.*not a file/i);
});

test('a failed cache write leaves the program working and the next project downloads again', async (t) => {
  const { install, flush, files, installed, registry, packages } = await projects(t);
  const write = files.write;
  const warning = t.mock.method(console, 'warn', () => {});
  t.mock.method(files, 'write', async (...args: Parameters<typeof write>) => {
    const [place, path] = args;
    if (place.volume) {
      packages.set(path, new Blob(['interrupted']));
      throw new ApiError(507, 'full disk');
    }
    await write(...args);
  }, { times: 2 });
  await install('shop');
  await flush();
  assert.equal(installed.get('shop'), 'stand-in 1.0.1');
  assert.equal(warning.mock.callCount(), 1);
  await install('blog');
  await flush();
  await install('notes');
  await flush();
  assert.equal(registry.downloads, 2);
  assert.equal(installed.get('notes'), 'stand-in 1.0.1');
});

test('on a nearly full disk only the installed program needs space', async (t) => {
  const { install, flush, disk, installed } = await projects(t);
  disk.free = 1e9;
  const note = t.mock.method(console, 'info', () => {});
  await install('shop');
  await flush();
  assert.equal(installed.get('shop'), 'stand-in 1.0.1');
  assert.equal(disk.volume, undefined);
  assert.equal(note.mock.callCount(), 1, 'say why the copy was skipped');
  assert.match(note.mock.calls[0]!.arguments.join(' '), /did not save.*1 GB free/i);
});

test('the installer stops if the engine cannot identify the libraries in the project', async (t) => {
  const { install, files, registry } = await projects(t);
  const offline = new ApiError(503, 'engine unavailable');
  const list = files.list;
  t.mock.method(files, 'list', async (...args: Parameters<typeof list>) => {
    if (args[1] === '/lib') throw offline;
    return list(...args);
  });
  await assert.rejects(install('shop'), (error) => error === offline);
  assert.equal(registry.downloads, 0);
});

test('a registry 404 is reported and a failed lookup never starts an installation', async (t) => {
  const { install, registry, files, disk } = await projects(t);
  const offline = new ApiError(503, 'engine unavailable');
  t.mock.method(files, 'list', async () => {
    throw offline;
  }, { times: 1 });
  await assert.rejects(install('shop'), (error) => error === offline);
  assert.equal(registry.downloads, 0);
  registry.status = 404;
  await assert.rejects(install('blog'), /registry.npmjs.org says 404 for .*\/latest/);
  assert.equal(disk.volume, undefined);
});

test('a bad PATH entry is skipped for lookup and first install, while engine errors still stop', async (t) => {
  const place = inProject('shop');
  place.env.PATH = '/not-a-folder:/loop:/bin';
  const notFolder = new ApiError(409, '/not-a-folder: not a directory');
  const loop = new ApiError(400, '/loop: is a link that leads to itself');
  let installed = '/bin/' + agent.command;
  const files = {
    async stat(_: unknown, path: string) {
      if (path.startsWith('/not-a-folder/')) throw notFolder;
      if (path.startsWith('/loop/')) throw loop;
      if (path === installed) return { type: 'file' };
      throw new ApiError(404, 'no such file');
    },
    list: async () => [{ name: '1.1' }],
  };
  const clients = { cauldron: { files } } as unknown as Clients;
  assert.equal(await findAgent(clients, place, agent), installed);
  installed = `${FOLDER}/${agent.id}/1.1/${agent.command}`;
  assert.equal(await findAgent(clients, place, agent), installed);
  installed = '';
  assert.equal(await findAgent(clients, place, agent), undefined);
  // When absent everywhere, bad PATH entries still allow a first install into /opt/cauldron-agents.
  const shop = inProject('shop');
  shop.env.PATH = '/not-a-folder:/loop:/bin';
  const fresh = await projects(t);
  const origStat = fresh.files.stat;
  t.mock.method(fresh.files, 'stat', async (...args: Parameters<typeof origStat>) => {
    if (args[1].startsWith('/not-a-folder/')) throw notFolder;
    if (args[1].startsWith('/loop/')) throw loop;
    return origStat(...args);
  });
  await fresh.install('shop', shop);
  await fresh.flush();
  assert.equal(fresh.installed.get('shop'), 'stand-in 1.0.1');
  const offline = new ApiError(503, 'engine unavailable');
  files.stat = async () => { throw offline; };
  await assert.rejects(findAgent(clients, place, agent), (error) => error === offline);
  const disconnected = new Error('connection closed');
  files.stat = async () => { throw disconnected; };
  await assert.rejects(findAgent(clients, place, agent), (error) => error === disconnected);
});

for (const phase of ['metadata', 'archive']) {
  test(`a stalled ${phase} request lets the waiting project make its own download`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const started = Promise.withResolvers<AbortSignal | undefined>();
    let stop: ((error: Error) => void) | undefined;
    const { install, installed, progress } = await projects(t, (url, answer, signal) => {
      if (stop || url.endsWith('/latest') !== (phase === 'metadata')) return answer;
      started.resolve(signal);
      signal?.addEventListener('abort', () => stop!(signal.reason), { once: true });
      if (phase === 'metadata') return new Promise<Response>((_, reject) => { stop = reject; });
      return new Response(new ReadableStream({ start(controller) {
        stop = error => controller.error(error);
        controller.enqueue(new Uint8Array(20));
      } }));
    });
    const first = install('shop').then(() => 'unexpected success', String);
    const signal = await started.promise;
    const second = install('blog');
    await setImmediate();
    t.mock.timers.tick(60_000);
    if (!signal?.aborted) stop!(new Error('test had to release the stalled download'));
    const [error] = await Promise.all([first, second]);
    assert.match(error, /registry.npmjs.org.*60 seconds.*check the network and try again/);
    assert.ok(progress.includes('Installation queued'));
    assert.equal(installed.has('shop'), false);
    assert.equal(installed.get('blog'), 'stand-in 1.0.1');
  });
}

test('a slow download may take several minutes if the bytes keep coming', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { install, installed } = await projects(t, async (url, answer) => {
    if (url.endsWith('/latest')) return answer;
    const bytes = new Uint8Array(await answer.arrayBuffer());
    const step = Math.ceil(bytes.length / 4);
    let at = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        await setImmediate();
        t.mock.timers.tick(50_000);
        controller.enqueue(bytes.subarray(at, at + step));
        at += step;
        if (at >= bytes.length) controller.close();
      },
    }));
  });
  await install('shop');
  assert.equal(installed.get('shop'), 'stand-in 1.0.1');
});
