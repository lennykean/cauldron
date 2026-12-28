// How the tests reach the engine from Node. It is a program on this PC, or wasm in another thread.

import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageConnection, messagePortChannel, WebSocketConnection, type Connection } from '../../../extension/api-client/src/index.ts';
import { Cauldron } from '../../web/cauldron.ts';
import { serve } from '../../web/daemon.ts';
import { createStandIns } from '../../web/stand-ins.ts';
import { SocketConnection } from '../docker.ts';
import { startServer } from '../server.ts';

export { startServer };

const folders: string[] = [];

/** An empty folder for an engine. */
export async function createFolder(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), 'cauldron-test-'));
  folders.push(folder);
  return folder;
}

export const filesIn = (folder: string): Promise<string[]> => readdir(folder);

/** All bytes that the engine has on the disk, one letter for each. */
export async function textIn(folder: string): Promise<string> {
  const files = (await readdir(folder)).map((name) => readFile(join(folder, name), 'latin1'));
  return (await Promise.all(files)).join('\n');
}

export const removeFolders = async (): Promise<void> => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
};

const server = await startServer();
const near = await Cauldron.start({ folder: await createFolder() });
/** Its machine and its images are in this thread. */
const far = await Cauldron.start({ folder: await createFolder(), parts: await createStandIns() });
const socket = join(await createFolder(), 'docker.sock');
const daemon = await serve(near, { socket });

export const disconnect = async (): Promise<void> => {
  await server.close();
  await daemon.close();
  near.stop();
  far.stop();
  await removeFolders();
};

/** Every caller gets a port of its own. The tests expect that connecting takes no time. */
const throughPort = (cauldron: Cauldron) => (): Connection => {
  const connection = cauldron.connect().then(({ port }) => new MessageConnection(messagePortChannel(port)));
  return { request: async (request) => (await connection).request(request) };
};

export const connect = (): Connection => new WebSocketConnection(server.address, server.token);

export const connections: Record<string, () => Connection> = {
  'through a WebSocket': connect,
  'through a MessagePort': throughPort(near),
  'with a machine in another thread': throughPort(far),
  'through HTTP': () => new SocketConnection(socket),
};
