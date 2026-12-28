// Clones belong to root, yet non-root and root users share the project files without "dubious ownership" or `chown`,
// while a Compose service database (postgres:17-alpine) keeps normal Docker volume ownership.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/owners.ts --out FOLDER
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { builtBridge } from '../../server/bridge.ts';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, finished, run } from './containers.ts';
import { serveRepository } from './repository.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'owners') } } });
mkdirSync(options.out, { recursive: true });
const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);

async function finishedNoWarnings(events: ReturnType<Awaited<ReturnType<typeof engineOf>>['cauldron']['environments']['open']>): Promise<void> {
  const warnings: string[] = [];
  const errors: string[] = [];
  for await (const event of await events) {
    if (event.type === 'message' && event.level === 'warning') warnings.push(event.text);
    if (event.type === 'message' && event.level === 'error') errors.push(event.text);
    if (event.type === 'end' && event.code) throw new Error([event.error, ...errors].filter(Boolean).join('\n'));
  }
  assert.deepEqual(warnings, [], `expected no warnings, got: ${warnings.join('; ')}`);
}

// Tiny project repo with a local npm package (no internet needed) and a Postgres service.
const source = mkdtempSync(join(tmpdir(), 'cauldron-owners-repo-'));
mkdirSync(join(source, '.devcontainer'), { recursive: true });
mkdirSync(join(source, 'dep'), { recursive: true });
writeFileSync(
  join(source, 'compose.yaml'),
  [
    'services:',
    '  dev:',
    '    image: node:24-alpine',
    '    user: node',
    '    command: ["sleep", "infinity"]',
    '    volumes:',
    '      - .:/workspaces/owners',
    '      - node_modules:/workspaces/owners/node_modules',
    '  db:',
    '    image: postgres:17-alpine',
    '    environment:',
    '      POSTGRES_PASSWORD: secret',
    '    volumes:',
    '      - pgdata:/var/lib/postgresql/data',
    'volumes:',
    '  node_modules:',
    '  pgdata:',
    '',
  ].join('\n'),
);
writeFileSync(
  join(source, '.devcontainer/devcontainer.json'),
  JSON.stringify({ dockerComposeFile: '../compose.yaml', service: 'dev', workspaceFolder: '/workspaces/owners', remoteUser: 'node' }, null, 2),
);
writeFileSync(join(source, 'dep/package.json'), JSON.stringify({ name: 'local-dep', version: '1.0.0', main: 'index.js' }, null, 2));
writeFileSync(join(source, 'dep/index.js'), 'module.exports = "ok";\n');
writeFileSync(
  join(source, 'package.json'),
  JSON.stringify({ name: 'owners-test', version: '1.0.0', dependencies: { 'local-dep': 'file:./dep' } }, null, 2),
);
writeFileSync(join(source, 'README.md'), 'owners test\n');

const repository = await serveRepository(source, 'owners');
const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
let code = 0;
try {
  const engine = await engineOf(editor.page);
  const { cauldron } = engine;
  say(`creating project from ${repository.address}`);
  await finished(cauldron.environments.create({ from: { git: repository.address }, name: 'owners' }));
  say('project created');

  // 1. git status as node (1000) and as root (0) in the same root-owned clone — zero dubious ownership.
  const nodeStatus = await run(engine, 'owners-dev', 'cd /workspaces/owners && id -u && git status --short --branch', 'node');
  assert.match(nodeStatus, /^1000\n## main/);
  const rootStatus = await run(engine, 'owners-dev', 'cd /workspaces/owners && id -u && git status --short --branch', '0:0');
  assert.match(rootStatus, /^0\n## main/);
  say('git status ok as node (1000) and root (0)');

  // 2. Empty nested volume (node_modules) was given to node (1000:1000) once; npm install writes into it cleanly.
  assert.equal((await run(engine, 'owners-dev', 'stat -c "%u:%g" /workspaces/owners/node_modules', '0:0')).trim(), '1000:1000');
  await run(engine, 'owners-dev', 'cd /workspaces/owners && npm install --offline --no-audit --no-fund && node -e "console.log(require(\'local-dep\'))"', 'node');
  await run(engine, 'owners-dev', 'cd /workspaces/owners && echo by-node > from-node.txt', 'node');
  assert.equal(await run(engine, 'owners-dev', 'cd /workspaces/owners && echo by-root >> from-node.txt && echo by-root > from-root.txt && cat from-node.txt', '0:0'), 'by-node\nby-root\n');
  assert.equal(await run(engine, 'owners-dev', 'cd /workspaces/owners && echo by-node >> from-root.txt && cat from-root.txt', 'node'), 'by-root\nby-node\n');
  say('nested node_modules (1000:1000), npm install and cross-user read/write ok');

  // 3. chown -R node . in a setup command, then root still owns its view and git status still passes.
  const afterChown = await run(engine, 'owners-dev', 'cd /workspaces/owners && chown -R node . && stat -c "%u:%g" . from-node.txt && git status --short --branch', '0:0');
  assert.match(afterChown, /^0:0\n0:0\n## main/);
  say('chown -R node . followed by root git status ok');

  // 4. SSH key owner and mode inside the project stay intact (600 stays 600, 644 stays 644).
  await run(engine, 'owners-dev', 'cd /workspaces/owners && echo key > id_ed25519 && chmod 600 id_ed25519 && echo pub > loose && chmod 644 loose', 'node');
  assert.equal(await run(engine, 'owners-dev', 'cd /workspaces/owners && stat -c "%u:%g %a" id_ed25519 loose', 'node'), '1000:1000 600\n1000:1000 644\n');
  assert.equal(await run(engine, 'owners-dev', 'cd /workspaces/owners && stat -c "%u:%g %a" id_ed25519 loose', '0:0'), '0:0 600\n0:0 644\n');
  say('SSH key owner and mode ok');

  // 5. postgres:17-alpine in the same project starts as before with normal Docker volume ownership (not fakeOwner).
  await until('postgres ready', async () => {
    try {
      await run(engine, 'owners-db-1', 'pg_isready -U postgres');
      return true;
    } catch {
      return false;
    }
  }, 120_000);
  const pgOwner = (await run(engine, 'owners-db-1', 'stat -c "%u:%g" /var/lib/postgresql/data', '0:0')).trim();
  assert.notEqual(pgOwner, '0:0', 'postgres data volume must keep real postgres ownership, not fakeOwner');
  say(`postgres:17-alpine ready (data dir owner ${pgOwner} seen as root)`);

  // 6. Existing project volume from an earlier version whose files were already chowned to 1000:1000 (Condition 3).
  await engine.docker.volumes.create({ Name: 'legacy' });
  const { Id: prepId } = await engine.docker.containers.create({
    name: 'legacy-prep',
    Image: 'node:24-alpine',
    Cmd: ['sleep', 'infinity'],
    HostConfig: { Binds: ['legacy:/work'] },
  });
  await engine.docker.containers.start(prepId);
  await run(
    engine,
    'legacy-prep',
    'cd /work && mkdir -p .devcontainer && printf \'{ "image": "node:24-alpine", "remoteUser": "node", "mounts": ["source=${localWorkspaceFolderBasename}-modules,target=${containerWorkspaceFolder}/node_modules,type=volume"] }\' > .devcontainer/devcontainer.json && printf "old\\n" > file.txt && printf "key\\n" > id_ed25519 && chmod 600 id_ed25519 && chown -R 1000:1000 /work',
    '0:0',
  );
  // Confirm on-disk owner is genuinely 1000:1000 (not 0:0) before it becomes an environment volume.
  assert.equal((await run(engine, 'legacy-prep', 'stat -c "%u:%g %a" /work/file.txt /work/id_ed25519', '0:0')).trim(), '1000:1000 644\n1000:1000 600');
  await engine.docker.containers.remove(prepId, { force: true });
  await finished(cauldron.environments.create({ from: { volume: 'legacy' }, name: 'legacy' }));
  // After becoming an environment volume (fakeOwner), both node (1000) and root (0) see themselves as owner while mode stays 600.
  await run(engine, 'legacy-dev', 'cd /workspaces/legacy && git init -q && git config user.name t && git config user.email t@t && git add . && git commit -q -m init', 'node');
  assert.equal((await run(engine, 'legacy-dev', 'cd /workspaces/legacy && stat -c "%u:%g %a" file.txt id_ed25519', 'node')).trim(), '1000:1000 644\n1000:1000 600');
  assert.equal((await run(engine, 'legacy-dev', 'cd /workspaces/legacy && stat -c "%u:%g %a" file.txt id_ed25519', '0:0')).trim(), '0:0 644\n0:0 600');
  assert.equal((await run(engine, 'legacy-dev', 'stat -c "%u:%g" /workspaces/legacy/node_modules', '0:0')).trim(), '1000:1000');
  await run(engine, 'legacy-dev', 'echo pkg > /workspaces/legacy/node_modules/pkg.txt', 'node');
  await run(engine, 'legacy-dev', 'cd /workspaces/legacy && git status --short', 'node');
  await run(engine, 'legacy-dev', 'cd /workspaces/legacy && git status --short', '0:0');
  say('upgraded 1000:1000 project volume and devcontainer.json node_modules volume ok');

  // 7. A nested volume that already has content of a service keeps its owner (70:70), untouched by give_empty_volumes.
  await engine.docker.volumes.create({ Name: 'seeded' });
  await engine.docker.volumes.create({ Name: 'service-data' });
  const { Id: seedPrep } = await engine.docker.containers.create({
    name: 'seeded-prep',
    Image: 'node:24-alpine',
    Cmd: ['sleep', 'infinity'],
    HostConfig: { Binds: ['seeded:/work', 'service-data:/data'] },
  });
  await engine.docker.containers.start(seedPrep);
  const seededCompose = [
    'services:',
    '  dev:',
    '    image: node:24-alpine',
    '    user: node',
    '    command: sleep infinity',
    '    volumes:',
    '      - .:/workspaces/seeded',
    '      - service-data:/workspaces/seeded/service-data',
    'volumes:',
    '  service-data:',
    '    external: true',
    '',
  ].join('\\n');
  await run(
    engine,
    'seeded-prep',
    `printf "${seededCompose}" > /work/compose.yaml && mkdir -p /work/.devcontainer && printf '{ "dockerComposeFile": "../compose.yaml", "service": "dev", "workspaceFolder": "/workspaces/seeded", "remoteUser": "node" }' > /work/.devcontainer/devcontainer.json && printf "db\\n" > /data/row && chown -R 70:70 /data`,
    '0:0',
  );
  await engine.docker.containers.remove(seedPrep, { force: true });
  await finished(cauldron.environments.create({ from: { volume: 'seeded' }, name: 'seeded', filesOnly: true }));
  await finishedNoWarnings(cauldron.environments.open('seeded', { take: ['service-data'] }));
  assert.equal((await run(engine, 'seeded-dev', 'stat -c "%u:%g" /workspaces/seeded/service-data /workspaces/seeded/service-data/row', '0:0')).trim(), '70:70\n70:70');
  say('pre-populated nested service volume kept 70:70 owner without warning');

  // 8. Rebuilding a project whose nested node_modules volume is already populated produces zero warnings and keeps 1000:1000.
  await finishedNoWarnings(cauldron.environments.rebuild('owners'));
  assert.equal((await run(engine, 'owners-dev', 'stat -c "%u:%g" /workspaces/owners/node_modules && cd /workspaces/owners && node -e "console.log(require(\'local-dep\'))"', 'node')).trim(), '1000:1000\nok');
  say('rebuild with populated node_modules produced zero warnings and kept 1000:1000');
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
}
await Promise.race([editor.close(), sleep(20_000)]);
repository.close();
rmSync(source, { recursive: true, force: true });
process.exit(code);
