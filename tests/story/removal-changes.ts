// Verifies that removing a project checks its engine-computed state before and after stopping,
// restarts containers on refusal, names collapsed ignored folders, and ends even with a continuous writer.
//
//   node tools/runner/oci.ts run alpine:3.20.5 alpine/git:v2.47.1 -- node tests/story/removal-changes.ts

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Cauldron } from '../../core/web/cauldron.ts';
import {
  CauldronClient,
  DockerClient,
  MessageConnection,
  messagePortChannel,
  type CreateContainerOptions,
  type Environment,
  type EnvironmentEvent,
  type ProjectChanges,
  type SeenChanges,
} from '../../extension/api-client/src/index.ts';

async function pull(docker: DockerClient, image: string): Promise<void> {
  for await (const { error } of await docker.images.pull(image)) if (error) throw new Error(error);
}

async function exec(docker: DockerClient, container: string, command: string): Promise<string> {
  const { Id } = await docker.exec.create(container, { Cmd: ['sh', '-c', command], AttachStdout: true, AttachStderr: true });
  const { output } = await docker.exec.start(Id);
  const decoder = new TextDecoder();
  let text = '';
  for await (const { data } of output) text += decoder.decode(data, { stream: true });
  const code = (await docker.exec.inspect(Id)).ExitCode;
  if (code) throw new Error(`"${command}" exited ${code}: ${text}`);
  return text;
}

async function runInImage(docker: DockerClient, image: string, volume: string, script: string): Promise<void> {
  const { Id } = await docker.containers.create({
    Image: image,
    Entrypoint: ['sh', '-c', script],
    HostConfig: { Binds: [`${volume}:/project`] },
  } as CreateContainerOptions);
  await docker.containers.start(Id);
  const { StatusCode } = await docker.containers.wait(Id);
  let text = '';
  const decoder = new TextDecoder();
  for await (const { data } of await docker.containers.logs(Id, { stdout: true, stderr: true })) {
    text += decoder.decode(data, { stream: true });
  }
  await docker.containers.remove(Id, { force: true });
  if (StatusCode !== 0) throw new Error(`${image} exited ${StatusCode}: ${text}`);
}

async function waitEnd(events: AsyncIterable<EnvironmentEvent>): Promise<void> {
  for await (const event of events) {
    if (event.type === 'end' && event.code !== 0) throw new Error(event.error ?? `exit ${event.code}`);
  }
}

interface RmOutcome {
  ok: boolean;
  reason?: 'changed' | 'unknown';
  changes?: ProjectChanges;
  text?: string;
}

async function tryRm(cauldron: CauldronClient, name: string, seen?: SeenChanges): Promise<RmOutcome> {
  let refused: { reason: 'changed' | 'unknown'; changes?: ProjectChanges; text: string } | undefined;
  const events: ReadableStream<EnvironmentEvent> = await cauldron.environments.rm(name, { files: true, ...(seen && { seen }) });
  for await (const event of events) {
    if (event.type === 'step' && event.status === 'error' && (event.reason === 'changed' || event.reason === 'unknown')) {
      refused = { reason: event.reason, changes: event.changes, text: event.text };
    }
    if (event.type === 'end') {
      if (event.code === 0) return { ok: true };
      if (refused) return { ok: false, ...refused, text: event.error ?? refused.text };
      throw new Error(event.error ?? `exit ${event.code}`);
    }
  }
  throw new Error('rm stream ended without end event');
}

const folder = await mkdtemp(join(tmpdir(), 'cauldron-removal-changes-'));
const service = Cauldron.open({ folder, parts: 'machine' });
let code = 0;

try {
  const connection = new MessageConnection(messagePortChannel((await service.connect()).port));
  const docker = new DockerClient(connection);
  const cauldron = new CauldronClient(connection);
  await docker.ping();

  await pull(docker, 'alpine:3.20.5');
  await pull(docker, 'alpine/git:v2.47.1');
  const tagRes = await connection.request({
    method: 'POST',
    path: '/v1.45/images/alpine/git:v2.47.1/tag?repo=alpine%2Fgit&tag=latest',
  });
  assert.equal(tagRes.status, 201, `tag alpine/git:latest returned ${tagRes.status}`);

  const envOf = async (name: string): Promise<Environment> => {
    const found = (await cauldron.environments.list()).find((one) => one.name === name);
    assert.ok(found, `expected environment ${name}`);
    return found;
  };
  const isGone = async (name: string): Promise<boolean> => !(await cauldron.environments.list()).some((one) => one.name === name);
  const isRunning = async (container: string): Promise<boolean> => (await docker.containers.inspect(container)).State.Running;

  /** Creates a real Git-backed runsOnly project using an in-volume origin remote + working clone. */
  async function createGitProject(name: string, compose: string): Promise<void> {
    await waitEnd(await cauldron.environments.create({ name, from: { folder: name }, runsOnly: true }));
    await cauldron.files.write({ volume: name }, '/compose.yaml', new TextEncoder().encode(compose));
    await runInImage(
      docker,
      'alpine/git:v2.47.1',
      name,
      [
        'set -eu',
        'git config --global user.email test@example.com',
        'git config --global user.name Test',
        'mkdir -p /tmp/origin',
        'git init -q -b main /tmp/origin',
        'cp /project/compose.yaml /tmp/origin/compose.yaml',
        'printf "node_modules/\\n.env\\ndata/\\n" > /tmp/origin/.gitignore',
        'echo base > /tmp/origin/README.md',
        'git -C /tmp/origin add .',
        'git -C /tmp/origin commit -q -m init',
        'git -C /tmp/origin checkout -q -b rel',
        'echo 1 > /tmp/origin/rel.txt',
        'git -C /tmp/origin add rel.txt',
        'git -C /tmp/origin commit -q -m rel',
        'git -C /tmp/origin tag -a v1 -m v1',
        'git -C /tmp/origin checkout -q main',
        'git -C /tmp/origin branch -q -D rel',
        'rm -f /project/compose.yaml',
        'git clone -q /tmp/origin /project',
      ].join('; '),
    );
    await waitEnd(await cauldron.environments.open(name));
    assert.equal(await isRunning(`${name}-web-1`), true, `${name}-web-1 running`);
    assert.ok((await envOf(name)).git, `${name} detected as Git repository`);
  }

  const plainCompose = [
    'services:',
    '  web:',
    '    image: alpine:3.20.5',
    '    command: sleep 1000',
    '    init: true',
    '    volumes: ["./:/work"]',
    '',
  ].join('\n');

  const timed = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    const from = performance.now();
    try {
      return await fn();
    } finally {
      console.log(`TIME ${what}: ${Math.round(performance.now() - from)} ms`);
    }
  };

  // Case 1: clean Git project goes with one click (even with server release tag on no branch),
  // plus timing comparison against rm without seen.
  await createGitProject('clean-git', plainCompose);
  {
    const state = await timed('clean Git, changes', () => cauldron.environments.changes('clean-git'));
    assert.deepEqual(state.paths, []);
    assert.equal(state.commits ?? 0, 0);
    assert.equal(state.stashes ?? 0, 0);
    assert.equal(state.unknown, undefined);
    const out = await timed('clean Git, rm with seen', () => tryRm(cauldron, 'clean-git', { sum: state.allSum! }));
    assert.equal(out.ok, true);
    assert.equal(await isGone('clean-git'), true);
  }
  await createGitProject('clean-git-noseen', plainCompose);
  {
    const out = await timed('clean Git, rm without seen', () => tryRm(cauldron, 'clean-git-noseen'));
    assert.equal(out.ok, true);
    assert.equal(await isGone('clean-git-noseen'), true);
  }
  console.log('PASS case 1: clean Git project');

  // Case 13 (Gate perf): 3,000 non-ignored Git files and 3,000 folder-copy files.
  await createGitProject('many-git', plainCompose);
  await exec(docker, 'many-git-web-1', 'mkdir -p /work/out; cd /work/out; i=0; while [ $i -lt 3000 ]; do echo $i > f$i; i=$((i+1)); done');
  {
    const q = await timed('Git, 3,000 new files, changes', () => cauldron.environments.changes('many-git'));
    assert.equal(q.paths.length, 200);
    assert.equal(q.hasMore, true);
    assert.equal(q.unknown, undefined);
    const out = await timed('Git, 3,000 new files, rm with seen', () => tryRm(cauldron, 'many-git', { sum: q.allSum! }));
    assert.equal(out.ok, true);
    assert.equal(await isGone('many-git'), true);
  }
  {
    await waitEnd(await cauldron.environments.create({ name: 'many-copy', from: { folder: 'many-copy' }, runsOnly: true }));
    await cauldron.files.write({ volume: 'many-copy' }, '/compose.yaml', new TextEncoder().encode(plainCompose));
    await waitEnd(await cauldron.environments.open('many-copy'));
    await new Promise((r) => setTimeout(r, 1100));
    await exec(docker, 'many-copy-web-1', 'mkdir -p /work/out; cd /work/out; i=0; while [ $i -lt 3000 ]; do echo $i > f$i; i=$((i+1)); done');
    const q = await timed('copy, 3,000 new files, changes', () => cauldron.environments.changes('many-copy'));
    assert.equal(q.paths.length, 200);
    assert.equal(q.hasMore, true);
    assert.equal(q.unknown, undefined);
    const out = await timed('copy, 3,000 new files, rm with seen', () => tryRm(cauldron, 'many-copy', { sum: q.allSum! }));
    assert.equal(out.ok, true);
    assert.equal(await isGone('many-copy'), true);
  }
  console.log('PASS case 13: 3,000 new files (Git + folder copy)');

  // Case 2: clean Git project with 205 files in ignored node_modules + .env -> Yes goes with no second question.
  await createGitProject('ignored-git', plainCompose);
  await exec(
    docker,
    'ignored-git-web-1',
    'set -e; mkdir -p /work/node_modules/pkg; i=0; while [ "$i" -lt 205 ]; do echo x > "/work/node_modules/pkg/f-$i.js"; i=$((i+1)); done; echo K=1 > /work/.env',
  );
  {
    const state = await cauldron.environments.changes('ignored-git');
    assert.deepEqual(state.paths, ['.env', 'node_modules']);
    assert.equal(state.hasMore ?? false, false);
    const out = await tryRm(cauldron, 'ignored-git', { sum: state.allSum! });
    assert.equal(out.ok, true);
    assert.equal(await isGone('ignored-git'), true);
  }
  console.log('PASS case 2: node_modules + .env collapsed, Yes goes with no second question');

  // Case 3: node_modules + .env, src/new.ts arrives while question is open -> asks again and names it.
  await createGitProject('open-race', plainCompose);
  await exec(docker, 'open-race-web-1', 'mkdir -p /work/node_modules/pkg && echo x > /work/node_modules/pkg/a.js && echo K=1 > /work/.env');
  {
    const q1 = await cauldron.environments.changes('open-race');
    assert.deepEqual(q1.paths, ['.env', 'node_modules']);
    await exec(docker, 'open-race-web-1', 'mkdir -p /work/src && echo export > /work/src/new.ts');
    const r1 = await tryRm(cauldron, 'open-race', { sum: q1.allSum! });
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'changed');
    assert.deepEqual(r1.changes?.paths, ['.env', 'node_modules', 'src/new.ts']);
    assert.equal(await isRunning('open-race-web-1'), true);
    const r2 = await tryRm(cauldron, 'open-race', { sum: r1.changes!.namesSum!, namesOnly: true });
    assert.equal(r2.ok, true);
    assert.equal(await isGone('open-race'), true);
  }
  console.log('PASS case 3: src/new.ts while question is open');

  // Case 4: src/new.ts arrives while programs stop (SIGTERM trap) -> refused, programs run again, asks again.
  const trapCompose = [
    'services:',
    '  web:',
    '    image: alpine:3.20.5',
    '    command: sh -c \'trap "mkdir -p /work/src && echo late > /work/src/new.ts; exit 0" TERM; while true; do sleep 1; done\'',
    '    volumes: ["./:/work"]',
    '',
  ].join('\n');
  await createGitProject('stop-race', trapCompose);
  await exec(docker, 'stop-race-web-1', 'mkdir -p /work/node_modules/pkg && echo x > /work/node_modules/pkg/a.js');
  {
    const q1 = await cauldron.environments.changes('stop-race');
    assert.deepEqual(q1.paths, ['node_modules']);
    const r1 = await tryRm(cauldron, 'stop-race', { sum: q1.allSum! });
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'changed');
    assert.deepEqual(r1.changes?.paths, ['node_modules', 'src/new.ts']);
    assert.equal(await isRunning('stop-race-web-1'), true, 'container restarted after refusal');
    // On Q2 namesOnly matches even though the SIGTERM trap rewrites src/new.ts.
    const r2 = await tryRm(cauldron, 'stop-race', { sum: r1.changes!.namesSum!, namesOnly: true });
    assert.equal(r2.ok, true);
    assert.equal(await isGone('stop-race'), true);
  }
  console.log('PASS case 4: src/new.ts while stopping -> restarted & re-asked');

  // Case 5: four files, one replaced by another -> asks again.
  await createGitProject('four-files', plainCompose);
  await exec(docker, 'four-files-web-1', 'cd /work && echo 1 > a && echo 2 > b && echo 3 > c && echo 4 > d');
  {
    const q1 = await cauldron.environments.changes('four-files');
    assert.deepEqual(q1.paths, ['a', 'b', 'c', 'd']);
    await exec(docker, 'four-files-web-1', 'cd /work && rm d && mkdir -p src && echo 5 > src/new.ts');
    const r1 = await tryRm(cauldron, 'four-files', { sum: q1.allSum! });
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'changed');
    assert.deepEqual(r1.changes?.paths, ['a', 'b', 'c', 'src/new.ts']);
    const r2 = await tryRm(cauldron, 'four-files', { sum: r1.changes!.namesSum!, namesOnly: true });
    assert.equal(r2.ok, true);
    assert.equal(await isGone('four-files'), true);
  }
  console.log('PASS case 5: four files, one replaced by another');

  // Case 6: file in question gets other contents, same size and same mtime -> asks again once.
  await createGitProject('same-size', plainCompose);
  await exec(docker, 'same-size-web-1', 'cd /work && printf aaa > note.txt && touch -d "@1700000000" note.txt');
  {
    const q1 = await cauldron.environments.changes('same-size');
    assert.deepEqual(q1.paths, ['note.txt']);
    await exec(docker, 'same-size-web-1', 'cd /work && printf bbb > note.txt && touch -d "@1700000000" note.txt');
    const r1 = await tryRm(cauldron, 'same-size', { sum: q1.allSum! });
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'changed');
    assert.equal(r1.changes?.namesSum, q1.namesSum);
    assert.notEqual(r1.changes?.allSum, q1.allSum);
    // Even if edited again to ccc, Q2 sends namesOnly so it asks only once.
    await exec(docker, 'same-size-web-1', 'cd /work && printf ccc > note.txt && touch -d "@1700000000" note.txt');
    const r2 = await tryRm(cauldron, 'same-size', { sum: r1.changes!.namesSum!, namesOnly: true });
    assert.equal(r2.ok, true);
    assert.equal(await isGone('same-size'), true);
  }
  console.log('PASS case 6: same-size content edit asks once');

  // Case 7: program writes into a listed file every 0.3s -> gone in at most two questions.
  const writerCompose = [
    'services:',
    '  web:',
    '    image: alpine:3.20.5',
    '    command: sh -c \'while true; do date +%s%N >> /work/tick.log; sleep 0.3; done\'',
    '    init: true',
    '    volumes: ["./:/work"]',
    '',
  ].join('\n');
  await createGitProject('tick-writer', writerCompose);
  await exec(docker, 'tick-writer-web-1', 'until [ -s /work/tick.log ]; do sleep 0.1; done');
  {
    const q1 = await cauldron.environments.changes('tick-writer');
    assert.deepEqual(q1.paths, ['tick.log']);
    await new Promise((r) => setTimeout(r, 700));
    const r1 = await tryRm(cauldron, 'tick-writer', { sum: q1.allSum! });
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'changed');
    await new Promise((r) => setTimeout(r, 700));
    const r2 = await tryRm(cauldron, 'tick-writer', { sum: r1.changes!.namesSum!, namesOnly: true });
    assert.equal(r2.ok, true);
    assert.equal(await isGone('tick-writer'), true);
  }
  console.log('PASS case 7: continuous writer gone in <= 2 questions');

  // Case 8: new commit and new stash -> asks again.
  await createGitProject('commit-stash', plainCompose);
  {
    const q1 = await cauldron.environments.changes('commit-stash');
    assert.deepEqual(q1.paths, []);
    await runInImage(
      docker,
      'alpine/git:v2.47.1',
      'commit-stash',
      'set -eu; cd /project; git config user.email a@b; git config user.name A; echo c1 > c1.txt; git add c1.txt; git commit -q -m c1',
    );
    const r1 = await tryRm(cauldron, 'commit-stash', { sum: q1.allSum! });
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'changed');
    assert.equal(r1.changes?.commits, 1);

    await runInImage(
      docker,
      'alpine/git:v2.47.1',
      'commit-stash',
      'set -eu; cd /project; echo s1 > README.md; git stash push -q -m s1',
    );
    const r2 = await tryRm(cauldron, 'commit-stash', { sum: r1.changes!.namesSum!, namesOnly: true });
    assert.equal(r2.ok, false);
    assert.equal(r2.reason, 'changed');
    assert.equal(r2.changes?.commits, 1);
    assert.equal(r2.changes?.stashes, 1);

    const r3 = await tryRm(cauldron, 'commit-stash', { sum: r2.changes!.namesSum!, namesOnly: true });
    assert.equal(r3.ok, true);
    assert.equal(await isGone('commit-stash'), true);
  }
  console.log('PASS case 8: new commit & new stash');

  // Case 11: folder copy — old-time files (52b11b016 + POST files/copy + old-time replace) and newer files.
  {
    const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');
    const markEntries: [string, string][] = [
      ['compose.yaml', sha256(plainCompose)],
      ['first', sha256('old')],
      ['second', sha256('new')],
    ];
    const mark = sha256(JSON.stringify(markEntries));
    await docker.volumes.create({ Name: 'old-seed' });
    await cauldron.files.write({ volume: 'old-seed' }, '/compose.yaml', new TextEncoder().encode(plainCompose));
    await cauldron.files.write({ volume: 'old-seed' }, '/first', new TextEncoder().encode('old'));
    await cauldron.files.write({ volume: 'old-seed' }, '/second', new TextEncoder().encode('new'));
    await cauldron.files.write({ volume: 'old-seed' }, '/one.jpg', new TextEncoder().encode('jpg-bytes'));
    await runInImage(
      docker,
      'alpine:3.20.5',
      'old-seed',
      'for f in /project/compose.yaml /project/first /project/second /project/one.jpg; do touch -d "@1600000000" "$f"; done',
    );
    await waitEnd(await cauldron.environments.create({ name: 'folder-copy', from: { folder: 'folder-copy', mark }, runsOnly: true }));
    for (const file of ['/compose.yaml', '/first', '/second']) {
      await cauldron.files.copy({ volume: 'old-seed' }, file, { volume: 'folder-copy' }, file);
    }
    await waitEnd(await cauldron.environments.open('folder-copy'));

    // Initially clean (matching mark).
    const clean = await cauldron.environments.changes('folder-copy');
    assert.deepEqual(clean.paths, []);
    assert.equal(clean.otherChanged ?? false, false);
    assert.equal(clean.unknown, undefined);

    // 52b11b016: cp -p adding a file and same-size overwrite with old timestamps set otherChanged.
    await exec(docker, 'folder-copy-web-1', 'cd /work && cp -p second added');
    const addedOld = await cauldron.environments.changes('folder-copy');
    assert.deepEqual(addedOld.paths, []);
    assert.equal(addedOld.otherChanged, true);
    assert.equal(addedOld.unknown, undefined);
    await exec(docker, 'folder-copy-web-1', 'cd /work && rm added && cp -p second first');
    const replacedOld = await cauldron.environments.changes('folder-copy');
    assert.deepEqual(replacedOld.paths, []);
    assert.equal(replacedOld.otherChanged, true);
    assert.equal(replacedOld.unknown, undefined);
    await exec(docker, 'folder-copy-web-1', 'cd /work && printf old > first && touch -r second first');
    const restored = await cauldron.environments.changes('folder-copy');
    assert.deepEqual(restored.paths, []);
    assert.equal(restored.otherChanged ?? false, false);
    assert.equal(restored.unknown, undefined);

    // Newer file arrives, then old-time file via POST files/copy arrives while question is open -> refused.
    await new Promise((r) => setTimeout(r, 1100));
    await exec(docker, 'folder-copy-web-1', 'echo 1 > /work/first.txt');
    const q1 = await cauldron.environments.changes('folder-copy');
    assert.deepEqual(q1.paths, ['first.txt']);
    await cauldron.files.copy({ volume: 'old-seed' }, '/one.jpg', { volume: 'folder-copy' }, '/one.jpg');
    const rOldAdd = await tryRm(cauldron, 'folder-copy', { sum: q1.allSum! });
    assert.equal(rOldAdd.ok, false);
    assert.equal(rOldAdd.reason, 'changed');
    assert.deepEqual(rOldAdd.changes?.paths, ['first.txt']);
    assert.notEqual(rOldAdd.changes?.namesSum, q1.namesSum);
    assert.equal(await isRunning('folder-copy-web-1'), true);
    assert.equal((await exec(docker, 'folder-copy-web-1', 'cat /work/one.jpg')).trim(), 'jpg-bytes');

    // Old file replaced with same size & old time while question is open -> refused.
    await exec(docker, 'folder-copy-web-1', 'cd /work && cp -p second first');
    const rOldRep = await tryRm(cauldron, 'folder-copy', { sum: rOldAdd.changes!.allSum! });
    assert.equal(rOldRep.ok, false);
    assert.equal(rOldRep.reason, 'changed');
    assert.equal((await exec(docker, 'folder-copy-web-1', 'cat /work/first')).trim(), 'new');

    // Newer second.txt arrives -> refused, names both, then Q2 removes cleanly.
    await exec(docker, 'folder-copy-web-1', 'echo 2 > /work/second.txt');
    const r1 = await tryRm(cauldron, 'folder-copy', { sum: rOldRep.changes!.allSum! });
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'changed');
    assert.deepEqual(r1.changes?.paths, ['first.txt', 'second.txt']);
    assert.equal(await isRunning('folder-copy-web-1'), true);
    const r2 = await tryRm(cauldron, 'folder-copy', { sum: r1.changes!.namesSum!, namesOnly: true });
    assert.equal(r2.ok, true);
    assert.equal(await isGone('folder-copy'), true);
    await docker.volumes.remove('old-seed');
  }
  console.log('PASS case 11: folder copy with old-time and newer files');

  // Case 12: multiple projects -> unchanged one removed, changed one refused & kept running.
  await createGitProject('multi-a', plainCompose);
  await createGitProject('multi-b', plainCompose);
  {
    const fa = await cauldron.environments.changes('multi-a');
    const fb = await cauldron.environments.changes('multi-b');
    await exec(docker, 'multi-b-web-1', 'echo oops > /work/unsaved.txt');
    const ra = await tryRm(cauldron, 'multi-a', { sum: fa.allSum! });
    const rb = await tryRm(cauldron, 'multi-b', { sum: fb.allSum! });
    assert.equal(ra.ok, true);
    assert.equal(await isGone('multi-a'), true);
    assert.equal(rb.ok, false);
    assert.equal(rb.reason, 'changed');
    assert.deepEqual(rb.changes?.paths, ['unsaved.txt']);
    assert.equal(await isRunning('multi-b-web-1'), true);
    const rb2 = await tryRm(cauldron, 'multi-b', { sum: rb.changes!.namesSum!, namesOnly: true });
    assert.equal(rb2.ok, true);
    assert.equal(await isGone('multi-b'), true);
  }
  console.log('PASS case 12: multi-select removes clean, re-asks changed');

  // Case 10: check fails after a clean look (alpine/git removed after look) -> Reason::Unknown, Yes removes it.
  await createGitProject('check-fails', plainCompose);
  {
    const q1 = await cauldron.environments.changes('check-fails');
    assert.deepEqual(q1.paths, []);
    await docker.images.remove('alpine/git:latest', { force: true });
    await docker.images.remove('alpine/git:v2.47.1', { force: true });
    const r1 = await tryRm(cauldron, 'check-fails', { sum: q1.allSum! });
    assert.equal(r1.ok, false);
    assert.equal(r1.reason, 'unknown');
    assert.ok(r1.changes?.unknown, `expected unknown reason: ${JSON.stringify(r1)}`);
    assert.equal(await isRunning('check-fails-web-1'), true);
    const r2 = await tryRm(cauldron, 'check-fails');
    assert.equal(r2.ok, true);
    assert.equal(await isGone('check-fails'), true);
  }
  console.log('PASS case 10: check fails after clean look');

  // Case 9: no alpine/git, no network -> changes returns unknown, Yes (no seen) removes it.
  {
    await waitEnd(await cauldron.environments.create({ name: 'offline-git', from: { folder: 'offline-git' }, runsOnly: true }));
    await cauldron.files.write({ volume: 'offline-git' }, '/compose.yaml', new TextEncoder().encode(plainCompose));
    await cauldron.files.createFolder({ volume: 'offline-git' }, '/.git');
    await cauldron.files.write({ volume: 'offline-git' }, '/.git/HEAD', new TextEncoder().encode('ref: refs/heads/main\n'));
    await waitEnd(await cauldron.environments.open('offline-git'));
    assert.ok((await envOf('offline-git')).git);
    const q1 = await cauldron.environments.changes('offline-git');
    assert.ok(q1.unknown, `expected unknown without alpine/git: ${JSON.stringify(q1)}`);
    const r1 = await tryRm(cauldron, 'offline-git');
    assert.equal(r1.ok, true);
    assert.equal(await isGone('offline-git'), true);
  }
  console.log('PASS case 9: no alpine/git, no network');

  console.log('ALL 12 CASES PASSED');
} catch (error) {
  console.error('removal-changes failed:', error);
  code = 1;
} finally {
  service.stop();
  await rm(folder, { recursive: true, force: true });
}
process.exit(code);
