/**
 * The real machine and the real image store, for the engine. Both only pass messages to workers of
 * their own, so they can live in the engine's thread.
 */

import { platform } from '#platform';
import type { Farewell } from '../../machine/src/farewell.ts';
import { type Folder, type ImageStore, type ImageStoreOptions, openImageStore } from '../../machine/src/images.ts';
import { Machine, type MachineEvents } from '../../machine/src/machine.ts';
import { createRoom, type SharedRoom } from '../../machine/src/shared-room.ts';
import type { ImageStoreHost } from '../../machine/src/types.ts';

export interface MachineSettings extends Pick<MachineEvents, 'onOpenPorts' | 'onRefused' | 'onBridge'> {
  /** Includes a pending switch before the worker reports the new bridge. */
  isBridgeUp?(): boolean;
  /** Where the files of the machine are, if a bundler has moved this code. */
  base?: string;
  /** Tells when the page goes away. */
  farewell?: Farewell;
  /** The kernel broke, and all containers are gone. */
  onBroken?(error: Error): void;
}

/** Images that come with the page, so that they need no network: for the terminal, and with the tools for dev environments. */
const OWN_IMAGES = {
  'docker.io/cauldron/terminal:latest': { config: 'terminal/terminal.json', layers: ['tools/tools.tar', 'terminal/terminal.tar'] },
  'docker.io/cauldron/tools:latest': { config: 'tools/tools.json', layers: ['tools/tools.tar'] },
};

async function openImages(folder: Folder, routes: Pick<ImageStoreOptions, 'published' | 'bridge'>, room: SharedRoom, base?: string): Promise<ImageStore> {
  /** machine/build.ts puts the files next to the machine. */
  const address = (path: string): string => {
    const [part, name] = path.split('/') as [string, string];
    return new URL(base ? name : `../../cli/${part}/dist/${name}`, base ?? import.meta.url).href;
  };
  const own = Object.fromEntries(
    Object.entries(OWN_IMAGES).map(([name, { config, layers }]) => [name, { config: address(config), layers: layers.map(address) }]),
  );
  const images = await openImageStore({ folder, room, ...routes, base, own });
  const pullOwn = async () => {
    for (const name of Object.keys(own)) {
      try {
        await images.pull({ name, platforms: [], login: null }, () => {});
      } catch (error) {
        // Everything else works without it.
        console.warn(`${name} is missing: ${error instanceof Error ? error.message : error}`);
      }
    }
  };
  await pullOwn();
  const saveAgain = images.saveAgain.bind(images);
  images.saveAgain = async () => {
    await saveAgain();
    await pullOwn();
  };
  return images;
}

/** `folder` is the one that the engine keeps its own files in. */
export async function openMachine(
  folder: string,
  { onBroken = () => {}, isBridgeUp, ...settings }: MachineSettings = {},
): Promise<{ runtime: Machine; images: ImageStoreHost; canPull: () => boolean }> {
  // Both use the same folder: the machine reads the files of images from there.
  const storage = { folder: await platform.subfolder(folder, 'machine'), room: createRoom() };
  let connected = false;
  let store: ImageStore | undefined;
  const machine = Machine.start({
    ...settings, storage,
    onBridge(state) {
      connected = state?.status === 'on';
      settings.onBridge?.(state);
      if (connected) store?.recoverLayers();
    },
  });
  const [runtime, images] = await Promise.all([
    machine,
    openImages(storage.folder, {
      published: async (port) => (await machine).connectToPort(port),
      bridge: {
        isUp: isBridgeUp ?? (() => connected),
        connect: async (host, port, signal) => (await machine).connectToRegistry(host, port, signal),
      },
    }, storage.room, settings.base),
  ]);
  // A static site may have to wait for its bridge before restoring omitted layers.
  store = images;
  if (images.canPull) images.recoverLayers();
  runtime.broken.catch(onBroken);
  return { runtime, images, canPull: () => images.canPull };
}
