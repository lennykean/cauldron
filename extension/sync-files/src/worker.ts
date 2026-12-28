// The worker that reads the files of one container for the other threads of the editor.
//
// It has its own way to the engine, so that it can answer while those that ask stand still.

import { CauldronClient, MessageConnection, messagePortChannel } from '@cauldron/api-client';
import type { Seat, Start } from './protocol.ts';
import { FileService } from './service.ts';

let service: Promise<FileService> | undefined;

/** First comes a `Start`, and then a `Seat` for each thread. */
self.onmessage = async ({ data }: MessageEvent<Start | Seat>) => {
  if ('questions' in data) return (await service)!.serve(data);
  service = begin(data);
  await service;
  self.postMessage('ready');
};

async function begin({ engine, container, news, packs = [] }: Start): Promise<FileService> {
  const { files } = new CauldronClient(new MessageConnection(messagePortChannel(engine)));
  const service = new FileService(files, { container }, news);
  await Promise.all([service.start(), ...packs.map((pack) => service.packs.load(pack))]);
  return service;
}
