// The side of measure-packages.ts that runs in the page.
import type { Read } from '../sandbox.ts';
import { measurePackages, Packages, type Step } from './packages.ts';

const read: Read = async (path) => {
  const response = await fetch(`/${path}`);
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

async function open(): Promise<Packages> {
  const top = await navigator.storage.getDirectory();
  const folder = await top.getDirectoryHandle('packages', { create: true });
  return Packages.open(read, { folder }, { base: new URL('/dist/', location.href).href });
}

let packages: Packages | undefined;

/** What the test calls. All of it takes and returns plain values. */
const methods = {
  measure: (files: number) => measurePackages(open, files, (text) => console.log(text)),
  open: async () => void (packages = await open()),
  run: (files: number, ...steps: Step[]) => packages!.run(files, ...steps),
  sync: () => packages!.machine.sync(),
  estimate: () => navigator.storage.estimate(),
};

export type PageMethods = typeof methods;

Object.assign(globalThis, { packages: methods });
