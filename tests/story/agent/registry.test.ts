// registry.sh builds under one fixed local name and removes the temporary port tag after pushing.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';

const script = join(import.meta.dirname, 'registry.sh');
const repoRoot = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim().replace(/\/\.git$/, '');

function setupFake(context: { after: (fn: () => void) => void }, failPush = false) {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-registry-test-'));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const bin = join(folder, 'bin');
  const pkg = join(folder, 'package');
  const log = join(folder, 'docker.log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(pkg, { recursive: true });
  const claude = join(pkg, 'claude');
  writeFileSync(claude, '#!/bin/sh\necho fake-claude\n');
  chmodSync(claude, 0o755);
  writeFileSync(join(pkg, 'package.json'), '{"name":"fake-claude"}\n');
  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$1" in
  build) echo "sha256:built123" ;;
  port) echo "127.0.0.1:43210" ;;
  push) ${failPush ? 'exit 1' : 'echo "$3"'} ;;
esac
`,
  );
  chmodSync(join(bin, 'docker'), 0o755);
  return { bin, claude, log };
}

test('builds under one fixed local tag and removes the port tag after push', (context) => {
  const { bin, claude, log } = setupFake(context);
  const run = spawnSync('sh', [script, claude], {
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  });
  const tag = run.stdout.match(/STORY_AGENT=([a-f0-9]+)/)?.[1];
  if (tag) context.after(() => rmSync(join(repoRoot, '.cache/story-agent', tag), { recursive: true, force: true }));
  assert.equal(run.status, 0, run.stderr);
  assert.ok(tag, `expected STORY_AGENT in stdout:\n${run.stdout}`);

  const commands = readFileSync(log, 'utf8').trim().split('\n');
  const build = commands.find((line) => line.startsWith('build '));
  assert.ok(build, `expected docker build:\n${commands.join('\n')}`);
  assert.match(build, /--tag cauldron-story-agent:latest\b/);
  assert.doesNotMatch(build, /--tag 127\.0\.0\.1:/);

  const remote = `127.0.0.1:43210/library/cauldron-agent:${tag}`;
  assert.ok(commands.includes(`tag sha256:built123 ${remote}`), commands.join('\n'));
  assert.ok(commands.includes(`push --quiet ${remote}`), commands.join('\n'));
  assert.ok(commands.includes(`rmi ${remote}`), commands.join('\n'));
  assert.ok(!commands.some((line) => line.startsWith('rmi cauldron-story-agent')), commands.join('\n'));
});

test('removes the port tag and registry container when push fails', (context) => {
  const { bin, claude, log } = setupFake(context, true);
  const run = spawnSync('sh', [script, claude], {
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);

  const commands = readFileSync(log, 'utf8').trim().split('\n');
  const tagCmd = commands.find((line) => line.startsWith('tag sha256:built123 '));
  assert.ok(tagCmd, commands.join('\n'));
  const remote = tagCmd.split(' ')[2]!;
  const hash = remote.split(':').at(-1)!;
  context.after(() => rmSync(join(repoRoot, '.cache/story-agent', hash), { recursive: true, force: true }));
  const pushIndex = commands.indexOf(`push --quiet ${remote}`);
  assert.ok(pushIndex >= 0, commands.join('\n'));
  const afterPush = commands.slice(pushIndex + 1);
  assert.ok(afterPush.includes(`rmi ${remote}`), afterPush.join('\n'));
  assert.ok(afterPush.includes(`rm -fv cauldron-story-agent-${hash}-registry`), afterPush.join('\n'));
});
