// Runs in the worker after the scripts of Node and of the extension host: waits for what the frame gets at the start, and
// begins. See the frame in editor/patches/30-extensions-for-the-desktop.patch.

import type { LoadedProgram } from '../src/environment.ts';
import { packsFrom, type Packs } from './packs.ts';
import type { StartNode, StoreFiles } from '../src/start.ts';

const { startNode, storeFiles, cauldronProgram } = globalThis as unknown as { startNode: StartNode; storeFiles: StoreFiles; cauldronProgram: LoadedProgram };
/** For the program, which is in the same script: see build.ts. */
declare const cauldronPacks: Packs;
const { port1: ours, port2: theirs } = new MessageChannel();
const texts = new MessageChannel();
// Node replaces the console with its own, and that one writes here.
const { log } = console;
texts.port1.onmessage = ({ data }) => log(data);

self.addEventListener('message', ({ data }) => {
  if (data?.type !== 'vscode.init') return;
  Object.assign(cauldronPacks, packsFrom(data.data.get('packs'), storeFiles));
  startNode({
    doors: data.data.get('doors'),
    texts: texts.port2,
    args: ['node', cauldronProgram.file],
    execPath: '/opt/cauldron/libexec/node',
    env: { VSCODE_WILL_SEND_MESSAGE_PORT: '1' },
    parent: ours,
  });
});
// From here on, VS Code talks to the program.
postMessage(theirs, { transfer: [theirs] });
