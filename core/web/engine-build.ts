/** The bytes that define the engine part of a checkpoint's build identity. */

import { platform } from '#platform';
import { sha256Hex } from '../../machine/src/checkpoint-format.ts';
import type { RuntimeHost } from '../../machine/src/types.ts';

const engineURL = new URL('../dist/web/wci_core_web_bg.wasm', import.meta.url);

export async function engineBuild(): Promise<string> {
  return sha256Hex(await platform.readModule(engineURL));
}

export async function compileEngine(withIdentity: boolean): Promise<[WebAssembly.Module, string?]> {
  if (!withIdentity) return [await platform.compile(engineURL)];
  // Hash and compile the very same bytes, even if a server update happens during startup.
  const bytes = await platform.readModule(engineURL);
  return Promise.all([WebAssembly.compile(bytes), sha256Hex(bytes)]);
}

export function bindEngineBuild(runtime: RuntimeHost, engineBuild: string): void {
  const begin = runtime.beginCheckpoint?.bind(runtime);
  const restore = runtime.restoreCheckpoint?.bind(runtime);
  const probe = runtime.probeCheckpoint?.bind(runtime);
  if (begin) runtime.beginCheckpoint = (options) => begin({ ...options, engineBuild });
  if (restore) runtime.restoreCheckpoint = (options) => restore({ ...options, engineBuild });
  if (probe) runtime.probeCheckpoint = (options) => probe({ ...options, engineBuild });
}
