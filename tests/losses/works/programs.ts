import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The text of a program that runs in a container. */
export const program = (name: string): string => readFileSync(join(import.meta.dirname, '../programs', name), 'utf8');
