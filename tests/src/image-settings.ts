// What an image and a command mean together. In real Docker, Docker does this by itself.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getRoot } from './images.ts';
import { rootfsFolder } from './paths.ts';
import type { Command } from './types.ts';

/** What we use of an image's configuration. */
export interface Configuration {
  Env?: string[];
  Entrypoint?: string[];
  Cmd?: string[];
  WorkingDir?: string;
  User?: string;
}

/** The files of an image, and its configuration. */
export async function openImage(name: string): Promise<{ archive: string; configuration: Configuration }> {
  const file = await getRoot(name);
  const configuration = JSON.parse(readFileSync(join(rootfsFolder, `${file}.json`), 'utf8')) as Configuration;
  return { archive: join(rootfsFolder, `${file}.tar`), configuration };
}

/** What Docker runs for a command. See `entrypoint` in `Command`. */
export function argumentsFor(command: Command, configuration: Configuration): string[] {
  if (!command.entrypoint) return command.args;
  const { Entrypoint, Cmd } = configuration;
  return [...(Entrypoint ?? []), ...(command.args.length ? command.args : (Cmd ?? []))];
}
