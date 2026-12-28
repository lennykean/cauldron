// The Linux programs of /opt/cauldron, in a container of our kernel that has nothing else for Linux.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { LINUX } from '../build.ts';
import { ourKernel, type Place, type Started } from './places.ts';

const BIN = '/opt/cauldron/bin';
let place: Place;

before(async () => {
  place = await ourKernel([LINUX]);
});
after(() => place?.close());

const text = async (stream: ReadableStream<Uint8Array>) => Buffer.from(await new Response(stream).arrayBuffer()).toString();
const write = async (program: Started, input: string) => {
  const writer = program.writable.getWriter();
  await writer.write(Buffer.from(input));
  writer.releaseLock();
};

/** Runs a program to its end. */
async function run(name: string, args: string[], input = ''): Promise<string> {
  const program = await place.tool(`${BIN}/${name}`, args, { TERM: 'xterm-256color' });
  if (input) await write(program, input);
  await program.writable.close().catch(() => {});
  const [output, errors, { exit }] = await Promise.all([text(program.readable), text(program.errors), program.ended]);
  assert.equal(exit, 0, `${name}: ${errors}`);
  return output + errors;
}

const TIME = { timeout: 120_000 };

test('ssh makes keys, and knows its version', TIME, async () => {
  assert.match(await run('ssh', ['-V']), /^OpenSSH_\d+\.\d+p\d+, OpenSSL 3/);
  await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'me', '-f', 'key']);
  assert.match(await run('ssh-keygen', ['-y', '-f', 'key']), /^ssh-ed25519 \S+ me\n$/);
  assert.match(await run('ssh-keygen', ['-q', '-t', 'rsa', '-b', '2048', '-N', '', '-f', 'old']), /^$/);
});

test('sqlite3 reads what an app writes that has the same database open', TIME, async () => {
  assert.equal(await run('sqlite3', ['shop.db', 'pragma journal_mode = wal; create table cart (item, count); insert into cart values (\'tea\', 2)']), 'wal\n');
  // It stays open like an app, with a log that only the shared memory explains.
  const app = await place.tool(`${BIN}/sqlite3`, ['shop.db']);
  const reader = app.readable.getReader();
  const answer = async () => Buffer.from((await reader.read()).value ?? []).toString();
  await write(app, "insert into cart values ('milk', 1); select count(*) from cart;\n");
  assert.equal(await answer(), '2\n');
  assert.equal(await run('sqlite3', ['-header', '-column', 'shop.db', 'select * from cart; insert into cart values (\'bread\', 1)']), 'item  count\n----  -----\ntea       2\nmilk      1\n');
  await write(app, 'select sum(count) from cart;\n');
  assert.equal(await answer(), '4\n');
  await app.writable.close();
  assert.deepEqual(await app.ended, { exit: 0, signal: null });
});

test('vim edits, and knows languages', TIME, async () => {
  await run('sqlite3', ['x.db', '.output page.ts', '.print const a = 1']);
  // As in a script: without a terminal, with commands.
  await run('vim', ['-es', '-u', 'NONE', '-c', '%s/1/2/', '-c', 'wq', 'page.ts']);
  const commands = ['filetype on', 'syntax on', 'edit', 'set verbosefile=/dev/stdout', 'echo getline(1) b:current_syntax synIDattr(synID(1, 1, 1), "name")', 'qa!'];
  const output = await run('vim', ['-es', '-u', 'NONE', '-N', ...commands.flatMap((command) => ['-c', command]), 'page.ts']);
  assert.equal(output.trim(), 'const a = 2 typescript typescriptVariable');
});
