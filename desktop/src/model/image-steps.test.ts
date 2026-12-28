import type { ImageStep } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layersOf, readStep } from './image-steps.ts';

test('all builders say the same in the end', () => {
  const read = (text: string) => {
    const { instruction, text: rest } = readStep(text);
    return `${instruction} ${rest}`.trim();
  };
  assert.equal(read('/bin/sh -c #(nop)  CMD ["nginx" "-g" "daemon off;"]'), 'CMD ["nginx" "-g" "daemon off;"]');
  assert.equal(read('/bin/sh -c #(nop) COPY file:4d1ffa2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d in /docker-entrypoint.d '), 'COPY files to /docker-entrypoint.d');
  assert.equal(read('/bin/sh -c set -x     && addgroup -g 101 -S nginx'), 'RUN set -x && addgroup -g 101 -S nginx');
  assert.equal(read('RUN /bin/sh -c set -eux; apk add tzdata # buildkit'), 'RUN set -eux; apk add tzdata');
  assert.equal(read('RUN |2 VERSION=1.2 ARCH=arm64 /bin/sh -c echo $VERSION # buildkit'), 'RUN echo $VERSION');
  assert.equal(read('|1 VERSION=1.2 /bin/sh -c make install'), 'RUN make install');
  assert.equal(read('RUN /bin/bash -o pipefail -c curl x | sh # buildkit'), 'RUN curl x | sh');
  assert.equal(read('EXPOSE map[443/tcp:{} 80/tcp:{}]'), 'EXPOSE 443/tcp 80/tcp');
  assert.equal(read('ENV PG_MAJOR=17'), 'ENV PG_MAJOR=17');
  assert.equal(read('ADD alpine-minirootfs-3.23.2-aarch64.tar.gz / # buildkit'), 'ADD alpine-minirootfs-3.23.2-aarch64.tar.gz /');
  assert.equal(read('bazel build ...'), 'bazel build ...');
});

test('settings belong to the layer below them', () => {
  const step = (CreatedBy: string, Size: number): ImageStep => ({ Id: '<missing>', Created: 1, CreatedBy, Tags: null, Size, Comment: '' });
  const layers = layersOf([step('CMD ["app"]', 0), step('USER app', 0), step('COPY app /app # buildkit', 40), step('ENV A=1', 0), step('ADD root.tar /', 900), step('ARG RELEASE', 0)]);
  assert.deepEqual(layers.map(({ step, size, settings }) => [step.instruction, size, settings.map(({ instruction, text }) => `${instruction} ${text}`)]), [
    ['ADD', 900, ['ARG RELEASE', 'ENV A=1']],
    ['COPY', 40, ['USER app', 'CMD ["app"]']],
  ]);
});
