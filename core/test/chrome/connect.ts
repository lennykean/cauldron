// How the tests reach the engine in Chrome: it runs as wasm in a worker, and they use a MessagePort.

import { MessageConnection, messagePortChannel, type Connection } from '../../../extension/api-client/src/index.ts';
import { Cauldron } from '../../web/cauldron.ts';
import { createStandIns } from '../../web/stand-ins.ts';

/** There is no address that somebody could connect to. */
export const startServer: undefined | (typeof import('../server.ts'))['startServer'] = undefined;

const root = () => navigator.storage.getDirectory();

/** An empty folder for an engine. */
export const createFolder = async (): Promise<string> => `test-${crypto.randomUUID()}`;

export const filesIn = async (folder: string): Promise<string[]> => Array.fromAsync((await (await root()).getDirectoryHandle(folder)).keys());

/** All bytes that the engine has on the disk, one letter for each. */
export async function textIn(folder: string): Promise<string> {
  let text = '';
  for await (const file of (await (await root()).getDirectoryHandle(folder)).values()) {
    if (file.kind === 'file') text += new TextDecoder('latin1').decode(await (await (file as FileSystemFileHandle).getFile()).arrayBuffer());
  }
  return text;
}

/** They are gone together with Chrome's profile. */
export const removeFolders = async (): Promise<void> => {};

const near = await Cauldron.start({ folder: await createFolder() });
/** Its machine and its images are in this page. */
const far = await Cauldron.start({ folder: await createFolder(), parts: await createStandIns() });

export const disconnect = async (): Promise<void> => {
  near.stop();
  far.stop();
};

/** Every caller gets a port of its own. The tests expect that connecting takes no time. */
const throughPort = (cauldron: Cauldron) => (): Connection => {
  const connection = cauldron.connect().then(({ port }) => new MessageConnection(messagePortChannel(port)));
  return { request: async (request) => (await connection).request(request) };
};

export const connect = throughPort(near);

export const connections: Record<string, () => Connection> = { 'through a MessagePort': connect, 'with a machine in another thread': throughPort(far) };
