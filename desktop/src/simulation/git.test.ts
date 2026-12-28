import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readText, startKit } from './test-kit.ts';

const repositories = {
  'github.com/acme/shop': { branches: ['main', 'fix/cart'], files: { 'package.json': '{}', 'src/index.js': 'hello\n' } },
  'github.com/acme/secret': { branches: ['main'], files: { 'a.txt': '' }, password: 'token' },
};

test('clones a repository into a volume, as the engine does it for a dev environment', async (t) => {
  const { docker, cauldron } = await startKit(t, { images: ['alpine/git'], repositories, speed: 20 });
  const { Id } = await docker.containers.create({ Image: 'alpine/git', Entrypoint: ['sleep', '1000'], WorkingDir: '/work', HostConfig: { Mounts: [{ Type: 'volume', Source: 'shop', Target: '/work' }] } });
  await docker.containers.start(Id);
  const git = async (args: string[], env: string[] = []) => {
    const exec = await docker.exec.create(Id, { Cmd: ['git', ...args], Env: env, AttachStdout: true, AttachStderr: true });
    const text = await readText((await docker.exec.start(exec.Id)).output);
    return { text, code: (await docker.exec.inspect(exec.Id)).ExitCode };
  };
  const clone = (address: string, ...more: string[]) => git(['clone', '--progress', '--recurse-submodules', ...more, '--', address, '.']);

  assert.deepEqual(await clone('https://example.com/a/b'), { text: "Cloning into '.'...\nfatal: unable to access 'https://example.com/a/b/': Could not resolve host: example.com\n", code: 128 });
  assert.match((await clone('https://github.com/acme/secret')).text, /could not read Username for 'https:\/\/github\.com': terminal prompts disabled/);
  assert.match((await clone('git@github.com:acme/none.git')).text, /Permission denied \(publickey\)/);
  assert.match((await clone('https://github.com/acme/shop', '--branch', 'dev')).text, /fatal: Remote branch dev not found in upstream origin/);
  assert.match((await git(['-c', 'credential.helper=x', 'clone', '--', 'https://github.com/acme/secret', 'x'], ['GIT_USERNAME=me', 'GIT_PASSWORD=no'])).text, /Authentication failed/);

  const { text, code } = await clone('https://github.com/acme/shop.git', '--branch', 'fix/cart');
  assert.equal(code, 0);
  assert.match(text, /Receiving objects: {2}\d\d% \(\d+\/46\), .* MiB\/s\rReceiving objects/);
  assert.match(text, /Resolving deltas: 100% \(14\/14\), done\.\n$/);
  const place = { volume: 'shop' };
  assert.equal(new TextDecoder().decode(await cauldron.files.read(place, '/src/index.js')), 'hello\n');
  assert.equal(new TextDecoder().decode(await cauldron.files.read(place, '/.git/HEAD')), 'ref: refs/heads/fix/cart\n');
});
