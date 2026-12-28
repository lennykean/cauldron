// The container that Git works in. main.ts sets it before anything of VS Code's Git extension runs.

import type { CauldronClient, FilePlace } from '@cauldron/api-client';
import type { Environment as OpenContainer } from '../../container-tools/api.ts';

export type { Program } from '../../container-tools/api.ts';

export interface Environment extends Pick<OpenContainer, 'home' | 'folder' | 'env' | 'spawn'> {
  readonly place: FilePlace;
  readonly files: CauldronClient['files'];
  /** Lets somebody edit a file for Git, and resolves when they are done. */
  edit(path: string): Promise<unknown>;
}

let current: Environment | undefined;

export function environment(): Environment {
  if (!current) throw new Error('No container is open');
  return current;
}

export function setEnvironment(environment: Environment): void {
  current = environment;
}
