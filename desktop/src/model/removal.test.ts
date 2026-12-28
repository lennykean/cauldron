import { ApiError, type ContainerSummary, type Environment, type EnvironmentEvent, type KeptThing, type ProjectChanges, type SeenChanges } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Engine } from './engine.ts';
import { afterRefusal, lookInto, RemovalRefusedError, removeRows, removeSeveral, removeWhole, resolveMany, resolveRemoved, seenOf, wordsForRemoval, wordsForSeveral, type Found, type Removed } from './removal.ts';
import { sortKept } from './space.ts';

const container = (name: string): Removed => ({ name, container: { Id: name, Image: name, Names: [`/${name}`] } as unknown as ContainerSummary });
const found = (more: Partial<Found> = {}): Found => ({ data: { named: [], unnamed: [] }, changed: { paths: [] }, inside: [], ...more });
const volume = (name: string) => ({ volume: name, name });
const project = (name: string, git = true): Removed => ({
  name,
  environment: {
    name,
    volume: name,
    volumePath: '/',
    runsOnly: true,
    created: 100,
    ...(git ? { git: { address: 'https://example.com/a/b', branch: 'main' } } : { source: { folder: name, mark: 'm1' } }),
  } as unknown as Environment,
});

function streamOf(events: EnvironmentEvent[]): ReadableStream<EnvironmentEvent> {
  return new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(event);
      controller.close();
    },
  });
}

function mockEngine(
  changes: (name: string) => Promise<ProjectChanges>,
  rm: (name: string, options?: { files?: boolean; seen?: SeenChanges }) => Promise<EnvironmentEvent[]>,
): Engine {
  return {
    docker: { volumes: { list: async () => [] }, containers: { list: async () => [] } },
    cauldron: {
      terminals: { list: async () => [] },
      environments: {
        changes,
        rm: async (name: string, options?: { files?: boolean; seen?: SeenChanges }) => streamOf(await rm(name, options)),
      },
    },
  } as unknown as Engine;
}

test('several containers are one question', () => {
  const words = wordsForSeveral([
    [container('postgres'), found({ data: { named: [volume('postgres-data')], unnamed: [] } })],
    [container('nginx'), found()],
    [container('redis'), found({ data: { named: [volume('redis-data')], unnamed: [] } })],
  ]);
  assert.equal(words.title, 'Remove 3 containers?');
  assert.equal(words.about, 'Files changed inside the containers are lost.');
  assert.equal(words.data, 'Permanently delete the volumes “postgres-data” and “redis-data”.');
  assert.equal(words.lost, undefined);
});

test('nothing is asked if nothing gets lost', () => {
  const { lost, ends, data } = wordsForSeveral([[container('nginx'), found()], [container('caddy'), found()]]);
  assert.deepEqual([lost, ends, data], [undefined, undefined, undefined]);
});

test('what is lost says where it is', () => {
  const stack: Removed = { name: 'shop', environment: { name: 'shop', runsOnly: true } as unknown as Environment };
  const words = wordsForSeveral([[container('nginx'), found()], [stack, found({ changed: undefined })]]);
  assert.equal(words.title, 'Remove 1 container and 1 project?');
  assert.equal(words.lost, 'in shop, what was changed in the files here');
});

test('the checkbox names a nonempty anonymous volume even when all its files have old dates', async () => {
  const older = 'a'.repeat(64);
  const notes = container('notes');
  Object.assign(notes.container!, { Labels: {}, Mounts: [{ Type: 'volume', Name: older, Destination: '/books' }] });
  const engine = {
    docker: {
      volumes: { list: async () => [{ Name: older, CreatedAt: '2026-12-24T12:00:00Z', Labels: { 'com.docker.volume.anonymous': '' } }] },
      containers: { list: async () => [notes.container] },
    },
    cauldron: { files: { list: async () => [{ name: 'draft', type: 'file', modified: 1 }] }, terminals: { list: async () => [] } },
  } as unknown as Engine;
  const only = await lookInto(engine, notes);
  assert.equal(wordsForRemoval(notes, only).data, undefined);
  const letters = found({ data: { named: [volume('letters')], unnamed: [] } });
  const together = wordsForSeveral([[notes, only], [container('post'), letters]]);
  assert.match(together.data!, /the volume “letters”/);
  assert.match(together.data!, /what “notes” has in \/books/);

  const mixed = wordsForRemoval(notes, { ...only, data: { named: letters.data.named, unnamed: only.data.unnamed } });
  assert.equal(mixed.data, together.data);
});

test('agreeing to remove letters alone cannot delete /books/note', async () => {
  const books = 'b'.repeat(64);
  const notes = container('notes');
  Object.assign(notes.container!, {
    Labels: {},
    Mounts: [{ Type: 'volume', Name: 'letters', Destination: '/letters' }, { Type: 'volume', Name: books, Destination: '/books' }],
  });
  const contents = new Map([['letters', 'display\n'], [books, 'personal-archive\n']]);
  let removed = '';
  const engine = {
    docker: {
      containers: {
        list: async () => [notes.container],
        remove: async (id: string) => { removed = id; },
      },
      volumes: {
        list: async () => [{ Name: 'letters' }, { Name: books, CreatedAt: '2026-12-24T12:00:00Z', Labels: { 'com.docker.volume.anonymous': '' } }],
        remove: async (name: string) => contents.delete(name),
      },
    },
    cauldron: {
      files: { list: async () => [{ name: 'note', type: 'file', size: 17, modified: Date.UTC(2000, 0, 1) }] },
      removeVolume: async (name: string, options?: { ifEmpty?: boolean }) => {
        if (options?.ifEmpty && contents.has(name)) throw new ApiError(409, 'not empty');
        contents.delete(name);
      },
      terminals: { list: async () => [] },
    },
  } as unknown as Engine;
  const seen = await lookInto(engine, notes);
  const choice = wordsForRemoval(notes, seen).data!;
  assert.match(choice, /the volume “letters”/);
  const agrees = !choice.includes('/books');
  await removeWhole(engine, notes, seen, agrees);
  assert.equal(removed, 'notes');
  assert.equal(contents.get(books), 'personal-archive\n');
  assert.equal(contents.has('letters'), !agrees);
  assert.match(choice, /what “notes” has in \/books/);
});

test('clean project goes with one click and sends its allSum to the engine', async () => {
  const shop = project('shop');
  const sent: Array<SeenChanges | undefined> = [];
  const engine = mockEngine(
    async () => ({ paths: [], namesSum: 'n0', allSum: 'a0' }),
    async (_name, options) => {
      sent.push(options?.seen);
      return [{ time: 1, type: 'end', code: 0 }];
    },
  );
  const f = await lookInto(engine, shop);
  assert.equal(wordsForRemoval(shop, f).lost, undefined);
  await removeWhole(engine, shop, f, false);
  assert.deepEqual(sent, [{ sum: 'a0' }]);
});

test('ignored folder and new file while question is open or stopping re-ask and name them', async () => {
  const shop = project('shop');
  const sent: Array<SeenChanges | undefined> = [];
  const initial: ProjectChanges = { paths: ['node_modules'], namesSum: 'n1', allSum: 'a1' };
  const afterNew: ProjectChanges = { paths: ['.env', 'node_modules', 'src/new.ts'], namesSum: 'n2', allSum: 'a2' };
  let call = 0;
  const engine = mockEngine(
    async () => initial,
    async (_name, options) => {
      sent.push(options?.seen);
      if (++call === 1) {
        return [
          {
            time: 1,
            type: 'step',
            step: 'files',
            status: 'error',
            reason: 'changed',
            changes: afterNew,
            restartErrors: ['web: port 8080 busy'],
            text: 'The files of shop changed before removal. Could not start again: web: port 8080 busy',
          },
          { time: 2, type: 'end', code: 1, error: 'The files of shop changed before removal. Could not start again: web: port 8080 busy' },
        ];
      }
      return [{ time: 3, type: 'end', code: 0 }];
    },
  );

  const q1 = await lookInto(engine, shop);
  assert.equal(wordsForRemoval(shop, q1).lost, 'node_modules, changed here');
  let refused: RemovalRefusedError | undefined;
  try {
    await removeWhole(engine, shop, q1, false);
  } catch (error) {
    refused = error as RemovalRefusedError;
  }
  assert.ok(refused instanceof RemovalRefusedError);
  assert.equal(refused.reason, 'changed');

  const q2 = afterRefusal(q1, refused, true);
  const words2 = wordsForRemoval(shop, q2);
  assert.equal(words2.lost, '.env, node_modules and src/new.ts, changed here');
  assert.match(words2.note!, /Files changed before removal\./);
  assert.match(words2.note!, /Could not start again: web: port 8080 busy/);
  assert.equal(q2.namesOnly, true);

  await removeWhole(engine, shop, q2, false);
  assert.deepEqual(sent, [{ sum: 'a1' }, { sum: 'n2', namesOnly: true }]);
});

test('four files with one replaced asks again and names the added file in the note', () => {
  const shop = project('shop');
  const q1 = found({ changed: { paths: ['a', 'b', 'c', 'd'], namesSum: 'n1', allSum: 'a1' } });
  assert.equal(wordsForRemoval(shop, q1).lost, '4 files, changed here');
  const err = new RemovalRefusedError('changed', { paths: ['a', 'b', 'c', 'src/new.ts'], namesSum: 'n2', allSum: 'a2' }, 'The files of shop changed before removal');
  const q2 = afterRefusal(q1, err, true);
  const words2 = wordsForRemoval(shop, q2);
  assert.equal(words2.lost, '4 files, changed here');
  assert.equal(words2.note, 'Files changed before removal (including src/new.ts).');
});

test('same-size edit asks once and continuous writer ends in at most two questions', async () => {
  const shop = project('shop');
  const sent: Array<SeenChanges | undefined> = [];
  let state: ProjectChanges = { paths: ['data/log.txt'], namesSum: 'n1', allSum: 'a1' };
  const engine = mockEngine(
    async () => state,
    async (_name, options) => {
      sent.push(options?.seen);
      // The writer changes the same file on each removal attempt.
      state = { paths: ['data/log.txt'], namesSum: 'n1', allSum: `a${sent.length + 1}` };
      const ok = options?.seen?.namesOnly ? options.seen.sum === state.namesSum : options?.seen?.sum === state.allSum;
      if (!ok) {
        return [
          { time: 1, type: 'step', step: 'files', status: 'error', reason: 'changed', changes: state, text: 'The files of shop changed before removal' },
          { time: 2, type: 'end', code: 1, error: 'The files of shop changed before removal' },
        ];
      }
      return [{ time: 3, type: 'end', code: 0 }];
    },
  );
  const q1 = await lookInto(engine, shop);
  let err: RemovalRefusedError | undefined;
  try {
    await removeWhole(engine, shop, q1, false);
  } catch (error) {
    err = error as RemovalRefusedError;
  }
  assert.ok(err instanceof RemovalRefusedError);
  const q2 = afterRefusal(q1, err, true);
  await removeWhole(engine, shop, q2, false);
  assert.deepEqual(sent, [{ sum: 'a1' }, { sum: 'n1', namesOnly: true }]);
});

test('new commit and new stash update the question and sums', () => {
  const shop = project('shop');
  const q1 = found({ changed: { paths: ['a.txt'], namesSum: 'n1', allSum: 'a1' } });
  const err = new RemovalRefusedError('changed', { paths: ['a.txt'], commits: 1, stashes: 2, namesSum: 'n2', allSum: 'a2' }, 'changed');
  const q2 = afterRefusal(q1, err, true);
  assert.equal(wordsForRemoval(shop, q2).lost, 'a.txt, changed here, 1 unpushed commit and 2 stashes');
  assert.deepEqual(seenOf(q2), { sum: 'n2', namesOnly: true });
});

test('no alpine/git or check failure asks what was changed and Yes sends no seen', async () => {
  const shop = project('shop');
  const sent: Array<SeenChanges | undefined> = [];

  // Case 9: lookInto gets unknown (no alpine/git, no network).
  const offline = mockEngine(
    async () => ({ paths: [], unknown: 'No such image: alpine/git' }),
    async (_name, options) => {
      sent.push(options?.seen);
      return [{ time: 1, type: 'end', code: 0 }];
    },
  );
  const f1 = await lookInto(offline, shop);
  assert.equal(wordsForRemoval(shop, f1).lost, 'what was changed in the files here');
  assert.equal(seenOf(f1), undefined);
  await removeWhole(offline, shop, f1, false);
  assert.deepEqual(sent, [undefined]);

  // Case 10: clean lookInto, then engine check fails with Reason::Unknown.
  const sent2: Array<SeenChanges | undefined> = [];
  let calls = 0;
  const flaky = mockEngine(
    async () => ({ paths: [], namesSum: 'n0', allSum: 'a0' }),
    async (_name, options) => {
      sent2.push(options?.seen);
      if (++calls === 1) {
        return [
          {
            time: 1,
            type: 'step',
            step: 'files',
            status: 'error',
            reason: 'unknown',
            changes: { paths: [], unknown: 'alpine/git was removed' },
            text: 'Cannot check the files of shop: alpine/git was removed',
          },
          { time: 2, type: 'end', code: 1, error: 'Cannot check the files of shop: alpine/git was removed' },
        ];
      }
      return [{ time: 3, type: 'end', code: 0 }];
    },
  );
  const f2 = await lookInto(flaky, shop);
  let err: RemovalRefusedError | undefined;
  try {
    await removeWhole(flaky, shop, f2, false);
  } catch (error) {
    err = error as RemovalRefusedError;
  }
  assert.ok(err instanceof RemovalRefusedError);
  assert.equal(err.reason, 'unknown');
  const q2 = afterRefusal(f2, err, false);
  const words = wordsForRemoval(shop, q2);
  assert.equal(words.lost, 'what was changed in the files here');
  assert.match(words.note!, /Cannot find out what changed in the files: alpine\/git was removed/);
  assert.equal(seenOf(q2), undefined);
  await removeWhole(flaky, shop, q2, false);
  assert.deepEqual(sent2, [{ sum: 'a0' }, undefined]);
});

test('multi-select removes unchanged projects and re-asks only changed ones', async () => {
  const a = project('alpha');
  const b = project('beta', false);
  const removed: string[] = [];
  const engine = mockEngine(
    async () => ({ paths: [], namesSum: 'n0', allSum: 'a0' }),
    async (name) => {
      if (name === 'beta') {
        return [
          {
            time: 1,
            type: 'step',
            step: 'files',
            status: 'error',
            reason: 'changed',
            changes: { paths: ['first', 'second'], namesSum: 'nb2', allSum: 'ab2' },
            text: 'The files of beta changed before removal',
          },
          { time: 2, type: 'end', code: 1, error: 'The files of beta changed before removal' },
        ];
      }
      removed.push(name);
      return [{ time: 1, type: 'end', code: 0 }];
    },
  );
  const errors: string[] = [];
  const { doneIds, refused } = await removeSeveral(
    engine,
    [
      { id: 'alpha', removed: a, found: found({ changed: { paths: [], namesSum: 'na0', allSum: 'aa0' } }) },
      { id: 'beta', removed: b, found: found({ changed: { paths: ['first'], namesSum: 'nb1', allSum: 'ab1' } }) },
    ],
    false,
    true,
    (one) => errors.push(one.name),
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(removed, ['alpha']);
  assert.deepEqual(doneIds, ['alpha']);
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.id, 'beta');
  assert.equal(wordsForSeveral(refused.map((r) => [r.removed, r.found])).lost, 'first and second, changed here');
});

test('removing a cache deletes an unowned volume and only empties one in use or with a project', async () => {
  const removedVolumes: string[] = [];
  const removedFiles: string[] = [];
  const cache = (id: string, more: Partial<{ project: string | null; neededBy: string[] }> = {}) => ({
    kind: 'volume' as const,
    id,
    names: [id],
    project: null,
    size: 12e6,
    layers: [],
    neededBy: [],
    isBusy: false,
    lastUsed: 0,
    lastUser: null,
    returns: 'byItself' as const,
    isCache: true,
    isOurs: false,
    ...more,
  });
  const loose = cache('shared-tools');
  const inUse = cache('live-cache', { neededBy: ['web'] });
  const ofProject = cache('shop_dev.cache', { project: 'shop' });
  const rows = sortKept({ kept: { layers: [], things: [loose, inUse, ofProject], total: 36e6 }, projects: [], others: [] }).back;
  assert.deepEqual(rows.map(({ id }) => id), ['volume:shared-tools', 'volume:live-cache', 'volume:shop_dev.cache']);
  const clients = {
    docker: { volumes: { remove: async (name: string) => { removedVolumes.push(name); } } },
    cauldron: {
      files: {
        list: async () => [{ name: 'pkg.tgz', type: 'file' }],
        remove: async ({ volume }: { volume: string }, path: string) => { removedFiles.push(`${volume}:${path}`); },
      },
    },
  } as unknown as Engine;
  const left = await removeRows(clients, rows, new AbortController().signal);
  assert.deepEqual(left, []);
  assert.deepEqual(removedVolumes, ['shared-tools']);
  assert.deepEqual(removedFiles, ['live-cache:/pkg.tgz', 'shop_dev.cache:/pkg.tgz']);
});

test('removing an empty volume from Space uses the engine ifEmpty check', async () => {
  const calls: { method: string; name: string; ifEmpty?: boolean }[] = [];
  const clients = {
    docker: {
      volumes: {
        remove: async (name: string) => { calls.push({ method: 'docker', name }); },
      },
    },
    cauldron: {
      files: {
        list: async () => {
          calls.push({ method: 'list', name: 'empty-vol' });
          return [];
        },
      },
      removeVolume: async (name: string, options?: { ifEmpty?: boolean }) => {
        calls.push({ method: 'cauldron', name, ifEmpty: options?.ifEmpty });
        throw new ApiError(409, `remove ${name}: volume is not empty`);
      },
    },
  } as unknown as Engine;
  const row = {
    id: 'volume:empty-vol',
    icon: 'volume' as const,
    name: 'empty-vol',
    about: '',
    size: 0,
    isCounting: false,
    returns: 'byItself' as const,
    lastUsed: 'now' as const,
    things: [{ kind: 'volume', id: 'empty-vol', names: ['empty-vol'], size: 0, returns: 'byItself', isCache: false } as KeptThing],
  };
  const left = await removeRows(clients, [row], new AbortController().signal);
  assert.deepEqual(calls, [{ method: 'cauldron', name: 'empty-vol', ifEmpty: true }]);
  assert.deepEqual(left, [{ row }]);
});

test('two-line restart error is preserved in the refusal note', async () => {
  const shop = project('shop');
  const multiLine = 'web: port 8080 busy\ncheck another program using it';
  const afterNew: ProjectChanges = { paths: ['a.txt'], namesSum: 'n2', allSum: 'a2' };
  const engine = mockEngine(
    async () => ({ paths: [], namesSum: 'n0', allSum: 'a0' }),
    async () => [
      {
        time: 1,
        type: 'step',
        step: 'files',
        status: 'error',
        reason: 'changed',
        changes: afterNew,
        restartErrors: [multiLine],
        text: `The files of shop changed before removal. Could not start again: ${multiLine}`,
      },
      { time: 2, type: 'end', code: 1, error: `The files of shop changed before removal. Could not start again: ${multiLine}` },
    ],
  );
  const q1 = await lookInto(engine, shop);
  let refused: RemovalRefusedError | undefined;
  try {
    await removeWhole(engine, shop, q1, false);
  } catch (error) {
    refused = error as RemovalRefusedError;
  }
  assert.ok(refused instanceof RemovalRefusedError);
  assert.deepEqual(refused.restartErrors, [multiLine]);
  const q2 = afterRefusal(q1, refused, false);
  assert.match(wordsForRemoval(shop, q2).note!, /web: port 8080 busy\ncheck another program using it/);
});

test('folder copy with old-time changes asks with other changed files and notes unlisted changes on refusal', async () => {
  const shop = project('shop', false);
  const sent: Array<SeenChanges | undefined> = [];
  const engine = mockEngine(
    async () => ({ paths: [], otherChanged: true, namesSum: 'n1', allSum: 'a1' }),
    async (_name, options) => {
      sent.push(options?.seen);
      return [{ time: 1, type: 'end', code: 0 }];
    },
  );
  const f1 = await lookInto(engine, shop);
  assert.equal(wordsForRemoval(shop, f1).lost, 'other changed files');
  await removeWhole(engine, shop, f1, false);
  assert.deepEqual(sent, [{ sum: 'a1' }]);

  // Refusal when an old-time file is added while a question with `first.txt` is open (namesSum changes, paths stay the same).
  const q1 = found({ changed: { paths: ['first.txt'], namesSum: 'n1', allSum: 'a1' } });
  const addedOld = new RemovalRefusedError('changed', { paths: ['first.txt'], namesSum: 'n2', allSum: 'a2' }, 'changed');
  assert.equal(wordsForRemoval(shop, afterRefusal(q1, addedOld, true)).note, 'Other files changed before removal.');

  // Refusal when an old-time file is replaced in place (same namesSum, different allSum, paths stay the same).
  const replacedOld = new RemovalRefusedError('changed', { paths: ['first.txt'], namesSum: 'n1', allSum: 'a3' }, 'changed');
  assert.equal(wordsForRemoval(shop, afterRefusal(q1, replacedOld, true)).note, 'Other files or their contents changed before removal.');
});

test('resolveRemoved asks the engine for projects when environment is missing and fails closed on errors', async () => {
  const diaryEnv = { name: 'diary', volume: 'diary', runsOnly: true } as unknown as Environment;
  let calls = 0;
  const engineWith = (list: () => Promise<Environment[]>) =>
    ({
      cauldron: {
        environments: {
          list: () => {
            calls++;
            return list();
          },
        },
      },
    }) as unknown as Engine;

  // Resolves a project whose environment has not reached the list yet.
  const resolved = await resolveRemoved(engineWith(async () => [diaryEnv]), { name: 'diary' });
  assert.equal(resolved.environment, diaryEnv);
  assert.equal(calls, 1);

  // Skips the call when container or environment is already known.
  await resolveRemoved(engineWith(async () => []), container('web'));
  await resolveRemoved(engineWith(async () => []), { name: 'diary', environment: diaryEnv });
  assert.equal(calls, 1);

  // Falls back to Compose stack when the engine does not support /environments (real Docker 404/501).
  for (const [status, message] of [[404, 'page not found'], [501, 'not supported']] as const) {
    const plain = await resolveRemoved(
      engineWith(async () => {
        throw new ApiError(status, message);
      }),
      { name: 'stack' },
    );
    assert.equal(plain.environment, undefined);
  }

  // Fails closed on transient errors instead of treating a project as a Compose stack.
  await assert.rejects(
    resolveRemoved(
      engineWith(async () => {
        throw new ApiError(500, 'engine busy');
      }),
      { name: 'diary' },
    ),
    /engine busy/,
  );

  // resolveMany issues at most one /environments call for several rows.
  calls = 0;
  const many = await resolveMany(engineWith(async () => [diaryEnv]), [
    container('web'),
    { name: 'diary' },
    { name: 'compose-only' },
  ]);
  assert.equal(calls, 1);
  assert.equal(many[1]!.environment, diaryEnv);
  assert.equal(many[2]!.environment, undefined);
});
