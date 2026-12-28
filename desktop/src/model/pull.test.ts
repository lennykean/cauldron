import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PullLayers, Speed, withTag } from './pull.ts';

test('layers keep their order, and each one goes through its steps', () => {
  const pull = new PullLayers();
  pull.add({ id: 'alpine', status: 'Pulling from library/nginx' });
  pull.add({ id: 'aaa', status: 'Already exists' });
  pull.add({ id: 'bbb', status: 'Pulling fs layer' });
  pull.add({ id: 'ccc', status: 'Pulling fs layer' });
  pull.add({ id: 'ccc', status: 'Waiting' });
  assert.deepEqual(pull.picture, { layers: [{ id: 'aaa', state: 'there', size: undefined, progress: 1 }, { id: 'bbb', state: 'waiting', size: undefined, progress: 0 }, { id: 'ccc', state: 'waiting', size: undefined, progress: 0 }], received: 0, total: 0, progress: 0 });
  pull.add({ id: 'bbb', status: 'Downloading', progressDetail: { current: 25, total: 100 } });
  assert.deepEqual([pull.picture.received, pull.picture.total, pull.picture.layers[1]!.progress], [25, 100, 0.25]);
  pull.add({ id: 'bbb', status: 'Verifying Checksum' });
  pull.add({ id: 'bbb', status: 'Download complete' });
  pull.add({ id: 'bbb', status: 'Extracting', progressDetail: { current: 50, total: 100 } });
  assert.deepEqual(pull.picture.layers[1], { id: 'bbb', state: 'extracting', size: 100, progress: 0.5 });
  pull.add({ id: 'bbb', status: 'Pull complete' });
  pull.add({ id: 'ccc', status: 'Downloading', progressDetail: { current: 300, total: 300 } });
  assert.deepEqual([pull.picture.received, pull.picture.total], [400, 400]);
  pull.add({ id: 'ccc', status: 'Pull complete' });
  assert.equal(pull.picture.progress, 1);
});

test('wci says the size of a layer before its download starts', () => {
  const pull = new PullLayers();
  pull.add({ id: 'aaa', status: 'Pulling fs layer', progressDetail: { size: 100 } });
  pull.add({ id: 'bbb', status: 'Pulling fs layer', progressDetail: { size: 300 } });
  pull.add({ id: 'bbb', status: 'Waiting' });
  assert.deepEqual([pull.picture.received, pull.picture.total], [0, 400]);
  pull.add({ id: 'aaa', status: 'Downloading', progressDetail: { current: 50, total: 100 } });
  assert.deepEqual([pull.picture.received, pull.picture.total, pull.picture.progress], [50, 400, 0.1]);
});

test('the description of the image does not count as a layer', () => {
  const pull = new PullLayers();
  pull.add({ id: 'bbb', status: 'Pulling fs layer' });
  pull.add({ id: 'cfg', status: 'Download complete' });
  pull.add({ status: 'Digest: sha256:123' });
  assert.deepEqual(pull.picture.layers.map(({ id }) => id), ['bbb']);
});

test('progress does not go back when a big layer turns up', () => {
  const pull = new PullLayers();
  for (const id of ['aaa', 'bbb']) pull.add({ id, status: 'Pulling fs layer' });
  pull.add({ id: 'aaa', status: 'Downloading', progressDetail: { current: 5e6, total: 5e6 } });
  const before = pull.picture.progress;
  assert.equal(before, 0.4);
  pull.add({ id: 'bbb', status: 'Downloading', progressDetail: { current: 1, total: 500e6 } });
  assert.equal(pull.picture.progress, before);
});

test('the speed is that of the last seconds', () => {
  const speed = new Speed();
  speed.add(0, 0);
  assert.equal(speed.value, 0);
  for (let time = 500; time <= 5000; time += 500) speed.add(time, time < 2500 ? 0 : (time - 2500) * 1000);
  assert.equal(Math.round(speed.value), Math.round((2_500_000 / 3000) * 1000));
});

test('an image without a tag is the latest', () => {
  assert.deepEqual(['nginx', 'nginx:alpine', 'localhost:5000/app', 'localhost:5000/app:1', 'a@sha256:12'].map(withTag), ['nginx:latest', 'nginx:alpine', 'localhost:5000/app:latest', 'localhost:5000/app:1', 'a@sha256:12']);
});
