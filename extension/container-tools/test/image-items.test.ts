import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ImageSummary } from '@cauldron/api-client';
import { imageBytes, imageNodes, OWN_IMAGE, removalTarget } from '../src/image-items.ts';

const image = (id: string, tags: string[] | null, labels: Record<string, string> | null = null): ImageSummary => ({
  Id: id,
  RepoTags: tags,
  RepoDigests: null,
  Created: 0,
  Size: 1000,
  Labels: labels,
});

test('shows the built-in terminal, hides tools and preserves user tags', () => {
  const nodes = imageNodes([
    image('sha256:1111111111111111', ['cauldron/terminal:latest'], { [OWN_IMAGE]: 'cauldron/terminal' }),
    image('sha256:2222222222222222', ['cauldron/tools:latest'], { [OWN_IMAGE]: 'cauldron/tools' }),
    // Derived image built FROM cauldron/terminal inherits the label but has its own repository.
    image('sha256:3333333333333333', ['my-app:1'], { [OWN_IMAGE]: 'cauldron/terminal' }),
    // Only the built-in tag is protected.
    image('sha256:4444444444444444', ['cauldron/terminal:latest', 'my-shell:1'], { [OWN_IMAGE]: 'cauldron/terminal' }),
    // Untagged image with only the inherited label is still shown.
    image('sha256:5555555555555555', ['<none>:<none>'], { [OWN_IMAGE]: 'cauldron/terminal' }),
    // Image with the same name but without the label is shown.
    image('sha256:6666666666666666', ['cauldron/terminal:latest'], null),
    // User image on a custom registry port is not confused with cauldron/terminal.
    image('sha256:7777777777777777', ['localhost:5000/cauldron/terminal:1'], { [OWN_IMAGE]: 'cauldron/terminal' }),
    image('sha256:8888888888888888', ['alpine:3.20.5', 'alpine:latest'], { other: '1' }),
    image('sha256:abcdef0123456789', ['<none>:<none>'], null),
  ]);
  assert.deepEqual(nodes.filter((node) => node.builtIn).map(({ image }) => image.Id), ['sha256:1111111111111111', 'sha256:4444444444444444']);
  assert.deepEqual(
    nodes.map(({ ref, label }) => ({ ref, label })),
    [
      { ref: 'cauldron/terminal:latest', label: 'cauldron/terminal' },
      { ref: 'my-app:1', label: 'my-app:1' },
      { ref: 'cauldron/terminal:latest', label: 'cauldron/terminal' },
      { ref: 'my-shell:1', label: 'my-shell:1' },
      { ref: 'sha256:5555555555555555', label: '555555555555' },
      { ref: 'cauldron/terminal:latest', label: 'cauldron/terminal:latest' },
      { ref: 'localhost:5000/cauldron/terminal:1', label: 'localhost:5000/cauldron/terminal:1' },
      { ref: 'alpine:3.20.5', label: 'alpine:3.20.5' },
      { ref: 'alpine:latest', label: 'alpine:latest' },
      { ref: 'sha256:abcdef0123456789', label: 'abcdef012345' },
    ],
  );
});

test('a user tag on the terminal remains visible and removable', () => {
  const nodes = imageNodes([
    image('id', ['docker.io/cauldron/terminal:latest', 'cauldron/terminal:dev', 'docker.io/cauldron/terminal:custom'], { [OWN_IMAGE]: 'cauldron/terminal' }),
    image('tools', ['docker.io/cauldron/tools:latest'], { [OWN_IMAGE]: 'cauldron/tools' }),
  ]);
  assert.equal(nodes.length, 3);
  assert.deepEqual(nodes.filter((node) => !node.builtIn).map(({ ref }) => ref), ['cauldron/terminal:dev', 'docker.io/cauldron/terminal:custom']);
});

test('a built-in selection permits a picker but an explicit removal never switches targets', () => {
  const terminal = image('terminal-id', ['docker.io/cauldron/terminal:latest'], { [OWN_IMAGE]: 'cauldron/terminal' });
  const images = [terminal, image('user', ['cauldron/terminal:dev'])];
  const [builtIn, user] = imageNodes(images);
  assert.deepEqual(removalTarget(images, undefined, builtIn), [{ label: 'cauldron/terminal:dev', ref: 'cauldron/terminal:dev' }]);
  assert.deepEqual(removalTarget([terminal], undefined, builtIn), []);
  assert.equal(removalTarget(images, undefined, user), user);
  assert.equal(removalTarget(images, builtIn, user), undefined);
  for (const ref of ['terminal-id', 'cauldron/terminal', 'docker.io/cauldron/terminal:latest']) {
    assert.equal(removalTarget(images, ref, user), undefined);
  }
  assert.equal(removalTarget(images, user, builtIn), user);
});

test('counts each listed image and each of its shared layers once', () => {
  const bundled = 'sha256:' + 'a'.repeat(64);
  const other = 'sha256:' + 'a'.repeat(63) + 'b';
  const terminal = (...tags: string[]) => image(bundled, ['cauldron/terminal:latest', ...tags], { [OWN_IMAGE]: 'cauldron/terminal' });
  const images = new Map([
    [bundled, { size: 5, layers: ['base', 'shell', 'base'] }],
    [other, { size: null, layers: ['base', 'app'] }],
  ]);
  const layers = new Map([['base', 30], ['shell', 10], ['app', 20]]);
  const total = (...list: ImageSummary[]) => imageBytes(imageNodes(list), images, layers);

  assert.equal(total(terminal()), 45);
  assert.equal(total(terminal('mine:1')), 45);
  assert.equal(total(terminal('mine:1', 'mine:2')), 45);
  assert.equal(total(terminal('mine:2'), image(other, ['app:1'])), 65);
  assert.equal(total(terminal(), image(other, null)), 65);
});

test('withholds a partial total while storage catches up to a new image', () => {
  const rows = imageNodes([image('a', ['a:1']), image('b', ['b:1'])]);
  const images = new Map([['a', { size: 4, layers: ['base'] }]]);
  const layers = new Map([['base', 12]]);
  assert.equal(imageBytes(rows, images, layers), undefined);
  images.set('b', { size: 0, layers: ['base', 'more'] });
  assert.equal(imageBytes(rows, images, layers), undefined);
  layers.set('more', 7);
  assert.equal(imageBytes(rows, images, layers), 23);
  layers.set('more', 9);
  assert.equal(imageBytes(rows, images, layers), 25);
});
