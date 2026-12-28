// Files through the engine's own requests. Its containers are stand-ins, so this needs no Docker, but the engine:
// node core/scripts/build.ts web

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe } from 'node:test';
import { DockerClient, MessageConnection, messagePortChannel, type FilePlace } from '@cauldron/api-client';
import { Cauldron } from '../../../core/web/cauldron.ts';
import { testFiles, type Place } from './files-cases.ts';

async function start(create: (docker: DockerClient) => Promise<FilePlace>): Promise<Place> {
  const folder = await mkdtemp(path.join(tmpdir(), 'container-tools-'));
  const cauldron = await Cauldron.start({ folder });
  const { port, disconnect } = await cauldron.connect();
  const connection = new MessageConnection(messagePortChannel(port));
  return {
    connection,
    place: await create(new DockerClient(connection)),
    async close() {
      disconnect();
      cauldron.stop();
      await rm(folder, { recursive: true, force: true });
    },
  };
}

describe('in a container that does not run', () => {
  testFiles(() =>
    start(async (docker) => {
      for await (const _ of await docker.images.pull('alpine:3.20.5'));
      return { container: (await docker.containers.create({ Image: 'alpine:3.20.5' })).Id };
    }),
  );
});

describe('in a volume', () => {
  testFiles(() => start(async (docker) => ({ volume: (await docker.volumes.create({ Name: 'Cache' })).Name })));
});
