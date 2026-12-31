import type { FoundImage } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bestFirst, runImages, worthOffering } from './known-images.ts';

const image = (name: string, star_count = 0, is_official = false): FoundImage => ({ name, description: '', star_count, is_official });
const names = (found: FoundImage[]) => found.map(({ name }) => name);

test('what somebody has typed comes first, and then what most people use', () => {
  const found = [image('one/cache'), image('two/cache', 7), image('big/cache', 900), image('cached', 3, true), image('cache', 1)];
  assert.deepEqual(names(bestFirst(found, 'cache')), ['cache', 'cached', 'big/cache', 'two/cache', 'one/cache']);
});

test('Run offers the local terminal first, without duplicates or the tools layer', () => {
  const here = new Map([['local/web', ['latest']], ['cauldron/terminal', ['latest']], ['cauldron/tools', ['latest']]]);
  const found = [image('cauldron/tools'), image('nginx'), image('cauldron/terminal')];
  const all = runImages(here, found, '', true);
  assert.deepEqual(names(all), ['cauldron/terminal', 'local/web', 'nginx']);
  assert.equal(all[0]?.description, 'Built in');
  assert.deepEqual(names(runImages(here, [], 'terminal', true)), ['cauldron/terminal']);
  assert.deepEqual(names(runImages(here, [], 'nginx', true)), []);
  assert.deepEqual(names(runImages(new Map(), [], '', false)), []);
});

test('Run recognizes Docker Hub prefixes without hiding user tags or other registries', () => {
  const here = new Map([
    ['docker.io/cauldron/terminal', ['latest', 'dev']],
    ['cauldron/terminal', ['custom', 'dev']],
    ['docker.io/cauldron/tools', ['latest']],
    ['registry.test/cauldron/terminal', ['latest']],
    ['cauldron/my-app', ['test']],
  ]);
  const found = ['cauldron/terminal', 'docker.io/cauldron/terminal', 'docker.io/cauldron/tools', 'cauldron/tools', 'nginx'].map((name) => image(name));
  assert.deepEqual(names(runImages(here, found, '', true)), [
    'cauldron/terminal', 'cauldron/terminal:dev', 'cauldron/terminal:custom', 'registry.test/cauldron/terminal', 'cauldron/my-app', 'nginx',
  ]);
  assert.deepEqual(names(runImages(here, [], 'docker.io/cauldron/terminal:latest', true)), ['cauldron/terminal']);
  assert.deepEqual(names(runImages(here, [], 'cauldron/terminal:dev', true)), ['cauldron/terminal:dev']);
});

test('nobody is led to an image that could be from anybody', () => {
  assert.deepEqual(names(worthOffering([image('one/cache', 9), image('big/cache', 10), image('cache', 0, true)])), ['big/cache', 'cache']);
});
