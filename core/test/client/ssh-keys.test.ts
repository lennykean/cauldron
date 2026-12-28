// Keys for SSH against the ssh-keygen of this PC, in both directions. All keys are made here and only for this.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { isSshSignature, newSshKey, readSshKey, signWithSshKey, type SshKey } from '../../web/ssh-keys.ts';

const bytes = (text: string) => new TextEncoder().encode(text);
let folder: string;
before(() => void (folder = mkdtempSync(path.join(os.tmpdir(), 'cauldron-ssh-'))));
after(() => rmSync(folder, { recursive: true, force: true }));

const keygen = (...args: string[]) => execFileSync('ssh-keygen', ['-q', ...args], { cwd: folder, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
function made(name: string, ...options: string[]): { secret: string; blob: Buffer } {
  keygen('-N', '', '-C', 'ada@example.test', '-f', name, ...options);
  return { secret: readFileSync(path.join(folder, name), 'utf8'), blob: Buffer.from(readFileSync(path.join(folder, `${name}.pub`), 'utf8').split(' ')[1]!, 'base64') };
}
const blobOf = ({ publicKey }: SshKey) => Buffer.from(publicKey);

/** Lets ssh-keygen check a signature: it signs files, in the same format as an agent signs a commit. */
async function check(key: SshKey, flags: number): Promise<void> {
  const line = (value: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, value.length]), value]);
  const hash = Buffer.from(await crypto.subtle.digest('SHA-512', bytes('a commit')));
  const about = [Buffer.from('git'), Buffer.alloc(0), Buffer.from('sha512')].map(line);
  const signature = await signWithSshKey(key.secret, new Uint8Array(Buffer.concat([Buffer.from('SSHSIG'), ...about, line(hash)])), flags);
  const long = (value: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(value.length);
    return Buffer.concat([length, value]);
  };
  const whole = Buffer.concat([Buffer.from('SSHSIG'), Buffer.from([0, 0, 0, 1]), long(blobOf(key)), ...about, long(Buffer.from(signature))]);
  writeFileSync(path.join(folder, 'signature'), `-----BEGIN SSH SIGNATURE-----\n${whole.toString('base64').replace(/.{70}/g, '$&\n')}\n-----END SSH SIGNATURE-----\n`);
  const type = blobOf(key).subarray(4, 4 + blobOf(key).readUInt32BE()).toString();
  writeFileSync(path.join(folder, 'allowed'), `ada ${type} ${blobOf(key).toString('base64')}\n`);
  const answer = execFileSync('ssh-keygen', ['-Y', 'verify', '-f', 'allowed', '-I', 'ada', '-n', 'git', '-s', 'signature'], { cwd: folder, input: 'a commit', encoding: 'utf8' });
  assert.match(answer, /Good "git" signature for ada/);
}

describe('keys that ssh-keygen has made', () => {
  const kinds: Record<string, string[]> = {
    ed25519: ['-t', 'ed25519'],
    rsa: ['-t', 'rsa', '-b', '2048'],
    ecdsa256: ['-t', 'ecdsa', '-b', '256'],
    ecdsa384: ['-t', 'ecdsa', '-b', '384'],
    ecdsa521: ['-t', 'ecdsa', '-b', '521'],
    'rsa-pem': ['-t', 'rsa', '-b', '3072', '-m', 'PEM'],
    'rsa-pkcs8': ['-t', 'rsa', '-b', '2048', '-m', 'PKCS8'],
    'ecdsa-pkcs8': ['-t', 'ecdsa', '-b', '256', '-m', 'PKCS8'],
  };
  for (const [name, options] of Object.entries(kinds)) {
    it(name, async () => {
      const { secret, blob } = made(name, ...options);
      const key = await readSshKey(`\n${secret.replaceAll('\n', '\r\n')}\n`);
      assert.deepEqual(blobOf(key), blob);
      assert.equal(key.comment, /-m/.test(options.join()) ? '' : 'ada@example.test');
      for (const flags of name.startsWith('rsa') ? [2, 4] : [0]) await check(key, flags);
    });
  }

  it('many of them, because some numbers begin with a zero', async () => {
    for (let i = 0; i < 40; i++) {
      const { secret, blob } = made(`many${i}`, '-t', 'ecdsa', '-b', '521');
      const key = await readSshKey(secret);
      assert.deepEqual(blobOf(key), blob);
      const data = crypto.getRandomValues(new Uint8Array(100));
      assert.ok(await isSshSignature(key.publicKey, await signWithSshKey(key.secret, data, 0), data));
    }
  });
});

it('a new key is one for OpenSSH', async () => {
  const key = await newSshKey();
  await check(key, 0);
  writeFileSync(path.join(folder, 'new.pub'), `ssh-ed25519 ${blobOf(key).toString('base64')}\n`);
  assert.match(keygen('-l', '-f', 'new.pub'), /^256 SHA256:\S+ .*\(ED25519\)/);
  assert.notDeepEqual(blobOf(await newSshKey()), blobOf(key));
});

it('a signature is only for this key and this text', async () => {
  const [one, other] = [await newSshKey(), await newSshKey()];
  const signature = new Uint8Array(await signWithSshKey(one.secret, bytes('a'), 0));
  assert.equal(await isSshSignature(one.publicKey, signature, bytes('a')), true);
  assert.equal(await isSshSignature(one.publicKey, signature, bytes('b')), false);
  assert.equal(await isSshSignature(other.publicKey, signature, bytes('a')), false);
  for (const nonsense of [new Uint8Array(), new Uint8Array(3), signature.subarray(0, 40), new Uint8Array(200).fill(255)]) {
    assert.equal(await isSshSignature(one.publicKey, nonsense, bytes('a')), false);
    assert.equal(await isSshSignature(nonsense, signature, bytes('a')), false);
  }
});

it('says what somebody can do about a file that is no such key', async () => {
  const { secret } = made('plain', '-t', 'ed25519');
  keygen('-t', 'ed25519', '-N', 'invented words', '-f', 'closed');
  keygen('-t', 'rsa', '-b', '2048', '-m', 'PEM', '-N', 'invented words', '-f', 'closed-pem');
  const read = (name: string) => readFileSync(path.join(folder, name), 'utf8');
  for (const [text, message] of [
    [read('closed'), /has a passphrase.*ssh-keygen -p/],
    [read('closed-pem'), /has a passphrase/],
    [read('plain.pub'), /public half/],
    [secret.replace(/.{30}\n-----END/, '\n-----END'), /damaged/],
    [secret.replace('BEGIN OPENSSH', 'BEGIN DSA').replace('END OPENSSH', 'END DSA'), /kind "DSA"/],
    ['hello', /not a private key/],
  ] as const) await assert.rejects(readSshKey(text), message);
  const rsa = await readSshKey(made('old', '-t', 'rsa', '-b', '2048').secret);
  await assert.rejects(signWithSshKey(rsa.secret, bytes('a'), 0), /SHA-1/);
});
