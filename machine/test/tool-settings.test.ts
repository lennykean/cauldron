import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { addToolSettings } from '../src/tool-settings.ts';

test('tools fetch through Scry while the bridge is off', () => {
  const page = addToolSettings(['PATH=/bin'], { place: 'page', bridge: false });
  assert.equal(page[0], 'PATH=/bin');
  assert.ok(page.includes('npm_config_registry=http://scry/https/registry.npmjs.org/'));
  assert.ok(!page.some((entry) => entry.startsWith('GIT_CONFIG')), 'GitHub does not let web pages read from it');
  assert.ok(page.includes('npm_config_audit=false'));
  const extension = addToolSettings([], { place: 'extension', bridge: false });
  assert.ok(extension.includes('GIT_CONFIG_KEY_0=url.http://scry/https/.insteadOf'));
  assert.ok(!extension.some((entry) => entry.startsWith('npm_config_audit')));
  assert.deepEqual(addToolSettings(['PATH=/bin'], { place: 'extension', bridge: true }), ['PATH=/bin']);
});

test('settings of the image and the user stay', () => {
  const env = ['NPM_CONFIG_REGISTRY=https://npm.example.com/', 'GIT_CONFIG_COUNT=2', 'PIP_INDEX_URL='];
  const all = addToolSettings(env, { place: 'extension', bridge: false });
  assert.deepEqual(all.slice(0, 3), env);
  assert.ok(!all.slice(3).some((entry) => /^(npm_config_registry|GIT_CONFIG|PIP_INDEX_URL)/.test(entry)));
});

test('Git speaks to the servers where Cauldron signs in without encryption', async () => {
  const env = addToolSettings(['PATH=/bin'], { place: 'page', bridge: true, gitHosts: ['github.com', 'git.example.com:3000'] });
  assert.equal(env.length, 2);
  const git = (args: string[], env: string[]) => {
    const own = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: '/nowhere' };
    return execFileSync('git', args, { env: { ...Object.fromEntries(env.map((entry) => entry.split(/=(.*)/s))), ...own }, encoding: 'utf8' }).trim();
  };
  const address = (url: string, all = env) => git(['ls-remote', '--get-url', url], all);
  assert.equal(address('https://github.com/acme/shop.git'), 'http://github.com/acme/shop.git');
  assert.equal(address('git@github.com:acme/shop.git'), 'http://github.com/acme/shop.git');
  assert.equal(address('ssh://git@github.com/acme/shop.git'), 'http://github.com/acme/shop.git');
  assert.equal(address('https://git.example.com:3000/x'), 'http://git.example.com:3000/x');
  for (const other of ['https://github.com.example.com/x', 'https://git.example.com/x', 'https://gitlab.com/x']) assert.equal(address(other), other);

  // Settings that somebody has given in the same way stay, and so do those with numbers.
  const more = addToolSettings(["GIT_CONFIG_PARAMETERS='user.name=Ada'", 'GIT_CONFIG_COUNT=0'], { place: 'page', bridge: true, gitHosts: ['github.com'] });
  assert.equal(git(['config', 'user.name'], more), 'Ada');
  assert.equal(address('https://github.com/x', more), 'http://github.com/x');

  const header = (env: string[]) => git(['config', '--get-urlmatch', 'http.extraHeader', 'http://github.com/x'], env);
  assert.throws(() => header(env), { status: 1 }, 'there is none');
  const silent = addToolSettings(['GCM_INTERACTIVE=never'], { place: 'page', bridge: true, gitHosts: ['github.com'] });
  assert.equal(header(silent), 'cauldron-silent: 1');
});
