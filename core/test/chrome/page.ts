// Runs the test files in this page.

import { run, type Result } from './node/test.ts';
import { Buffer } from './node/crypto.ts';

Object.assign(globalThis, { Buffer });

export async function runTests(files: string[]): Promise<Result[]> {
  for (const file of files) await import(file);
  return run();
}

Object.assign(globalThis, { runTests });
