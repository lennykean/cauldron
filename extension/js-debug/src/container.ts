// What js-debug needs from the container, apart from Node's modules.

import { answerSync, killTree, remember, setHost, type Host } from '@cauldron/node-api';
import bootloader from 'js-debug:bootloader';
import { FOLDER } from './folder.ts';
import { connectInspectors, type Place } from './inspectors.ts';

/** Has to run before js-debug does anything. `chromehash` is the code with which it compares scripts. */
export function useContainer(host: Host, place: Place, chromehash: Uint8Array): void {
  setHost(host);
  connectInspectors(place);
  remember(`${FOLDER}/chromehash_bg.wasm`, chromehash);
  // js-debug runs `terminateProcess.sh PID SIGNAL`, which needs `pgrep`, and waits for it.
  answerSync((command, [script, pid, signal]) => {
    if (command !== 'sh' || !script?.endsWith('/terminateProcess.sh')) return false;
    void killTree(Number(pid), signal === '9' ? 'SIGKILL' : 'SIGTERM').catch(() => {});
    return true;
  });
}

let isThere: Promise<void> | undefined;

/** Containers that are no projects do not have Cauldron's tools, so they get the one file that programs load. */
export function bringBootloader({ files }: Host): Promise<void> {
  const path = `${FOLDER}/bootloader.js`;
  const bring = async () => {
    if (await files.stat(path, true).catch(() => undefined)) return;
    await files.createFolder(FOLDER);
    await files.write(path, new TextEncoder().encode(bootloader));
  };
  return (isThere ??= bring().catch((error: unknown) => {
    isThere = undefined;
    throw error;
  }));
}
