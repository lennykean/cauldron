// The archives. Whether Docker and our engine read them is not tested here.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { toolFiles } from '../../tools/build.ts';
import { buildTerminal, NAME } from '../build.ts';

const build = () => buildTerminal(toolFiles({ cauldron: Buffer.from('the command'), tools: Buffer.from('others') }));
const digest = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

test('the same files make the same bytes', () => {
  const { id, archive } = build();
  const other = build();
  assert.deepEqual([other.id, digest(other.archive)], [id, digest(archive)]);
});

test('the config and the layer belong together', () => {
  const { id, config, layer } = build();
  assert.equal(digest(config), id);
  const layers = JSON.parse(config.toString()).rootfs.diff_ids;
  assert.deepEqual([layers.length, layers[1]], [2, digest(layer)]);
});

test('other programs can read the archives', () => {
  const { layer, config, archive } = build();
  const tar = (options: string[], input: Uint8Array) => execFileSync('tar', options, { input, encoding: 'utf8', maxBuffer: 1 << 24 });
  assert.match(tar(['-tvf', '-', 'usr/bin/docker', 'bin/ls'], layer), /bin\/ls -> \/opt\/cauldron\/bin\/ls\n.*docker -> \/opt\/cauldron\/bin\/docker\n$/);
  assert.deepEqual(JSON.parse(tar(['-xOf', '-', 'manifest.json'], archive))[0].RepoTags, [NAME]);
  const [tools] = JSON.parse(config.toString()).rootfs.diff_ids;
  const contents = execFileSync('tar', ['-xOf', '-', `blobs/${tools.replace(':', '/')}`], { input: archive, maxBuffer: 1 << 26 });
  assert.equal(tar(['-xOf', '-', 'opt/cauldron/bin/cauldron'], contents), 'the command');
});
