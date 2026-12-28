/** The Dockerfiles of `crates/dockerfile/tests/cases`, and the folder that they are built from. */

import { chmodSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { writeTar } from './tar.ts';

export const crate = join(import.meta.dirname, '../../crates/dockerfile/tests');

export interface Case {
  name: string;
  /** For example `['--target', 'x']`. */
  flags: string[];
  dockerfile: string;
}

export function readCases(file: string): Case[] {
  const parts = readFileSync(join(crate, 'cases', file), 'utf8').split(/^=== /m).slice(1);
  return parts.map((part) => {
    const end = part.indexOf('\n');
    const [name, ...flags] = part.slice(0, end).split(' ');
    return { name: name!, flags, dockerfile: part.slice(end + 1).replace(/\n\n$/, '\n') };
  });
}

/** What a Dockerfile takes from a registry, and not from a stage or from this test. */
export function baseImages({ dockerfile }: Case): string[] {
  const names = [...dockerfile.matchAll(/^\s*FROM\s+(?:--\S+\s+)?([a-z]+)(?=[\s:]|$)|--from=(busybox)/gim)].map((match) => match[1] ?? match[2]!);
  return [...new Set(names)].filter((name) => ['alpine', 'busybox'].includes(name));
}

const time = Date.UTC(2020, 0, 2, 3, 4, 5) / 1000;

/** Every case has the same files. */
export function writeContext(folder: string): void {
  const write = (path: string, content: string | Uint8Array, mode = 0o644) => {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), content);
    chmodSync(join(folder, path), mode);
    utimesSync(join(folder, path), time, time);
  };
  const archive = writeTar([
    { path: 'folder/', type: 'folder', mode: 0o750, uid: 1000, gid: 1000, time },
    { path: 'folder/program', type: 'file', mode: 0o4755, uid: 1000, gid: 100, time, content: Buffer.from('program\n') },
    { path: 'folder/link', type: 'link', mode: 0o777, uid: 0, gid: 0, time, target: 'program' },
    { path: 'top.txt', type: 'file', mode: 0o600, uid: 0, gid: 0, time, content: Buffer.from('top\n') },
  ]);
  write('a.txt', 'a\n');
  write('b.txt', 'bb\n');
  write('with space.txt', 'space\n');
  write('dir/one.md', '# One\n');
  write('dir/two.txt', 'two\n');
  write('dir/run.sh', '#!/bin/sh\necho run\n', 0o755);
  write('dir/private', 'private\n', 0o600);
  write('dir/sub/deep.txt', 'deep\n');
  write('dir/sub/note.md', 'note\n');
  write('archive.tar', archive);
  write('archive.tar.gz', gzipSync(archive));
  write('not-an-archive.tar.gz', 'this is no archive\n');
  write('ignored.txt', 'nobody should see this\n');
  write('ignored/file', 'nobody should see this\n');
  write('.dockerignore', '# comment\nignored*\n');
  mkdirSync(join(folder, 'dir/empty'), { recursive: true });
  symlinkSync('two.txt', join(folder, 'dir/link'));
  symlinkSync('/nowhere', join(folder, 'dir/broken'));
  for (const path of ['dir/empty', 'dir/sub', 'dir', 'ignored']) utimesSync(join(folder, path), time, time);
}
