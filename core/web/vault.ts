/**
 * Keeps the person's logins secret where they are stored. The engine decides who may use them, and gives this the
 * whole list to encrypt. docs/logins.md says what that protects from, and what it does not.
 */

import { platform } from '#platform';
import { isSshSignature, newSshKey, readSshKey, signWithSshKey, type SshKey } from './ssh-keys.ts';
import type { GitServers } from '../../machine/src/git-servers.ts';

/** What the engine needs. */
export interface VaultHost {
  seal(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
  /** Fails if this was sealed with another key, or if something in it has changed. */
  unseal(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
  /** Encrypts something with a key of 32 bytes that comes from the person. */
  lock(key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
  /** Fails if it is another key. */
  unlock(key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array>;
  /** Keys for SSH, see ssh-keys.ts. */
  newSshKey?(): Promise<SshKey>;
  readSshKey?(text: string): Promise<SshKey>;
  signSsh?(secret: string, data: Uint8Array<ArrayBuffer>, flags: number): Promise<Uint8Array>;
  isSshSignature?(publicKey: Uint8Array<ArrayBuffer>, signature: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<boolean>;
  /**
   * Asks a Git server whether a login opens this repository, such as `https://github.com/acme/shop.git`. `hidden` says
   * that the login is right, and that it does not see the repository.
   */
  tryGit?(address: string, write: boolean, account: string, secret: string): Promise<'works' | 'refused' | 'hidden' | 'unknown'>;
}

/** Somebody waits for the answer in a window. */
const PATIENCE = 20_000;

/** In bytes. This is what AES-GCM works with. */
const IV = 12;
/** Nothing else that was encrypted with this key can take the place of a list. */
const SEALED = new TextEncoder().encode('wci logins 1');
/** The same for what has a lock of its own. */
const LOCKED = new TextEncoder().encode('wci logins locked 1');

export class Vault implements VaultHost {
  readonly #folder: string;
  #key: Promise<CryptoKey> | undefined;
  #git: Promise<GitServers> | undefined;

  /** `folder` is the one that the engine keeps everything in. */
  constructor(folder: string) {
    this.#folder = folder;
  }

  async seal(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
    return encrypt(await this.#open(), data, SEALED);
  }

  async unseal(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
    return decrypt(await this.#open(), data, SEALED);
  }

  async lock(key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
    return encrypt(await imported(key), data, LOCKED);
  }

  async unlock(key: Uint8Array<ArrayBuffer>, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
    return decrypt(await imported(key), data, LOCKED);
  }

  newSshKey = newSshKey;
  readSshKey = readSshKey;
  signSsh = signWithSshKey;
  isSshSignature = isSshSignature;

  async tryGit(address: string, write: boolean, account: string, secret: string): Promise<'works' | 'refused' | 'hidden' | 'unknown'> {
    const { protocol, host, pathname } = new URL(address);
    // The way there only knows servers with encryption.
    if (protocol !== 'https:') return 'unknown';
    // What Git asks first. It changes nothing.
    const target = `${pathname}/info/refs?service=git-${write ? 'receive' : 'upload'}-pack`;
    const login = new TextEncoder().encode(`${account}:${secret}`);
    const headers = { authorization: `Basic ${btoa(String.fromCharCode(...login))}` };
    const signal = AbortSignal.timeout(PATIENCE);
    try {
      this.#git ??= platform.openGitServers?.();
      if (!this.#git) return 'unknown';
      const { status, body } = await (await this.#git).send({ host, method: 'GET', target, headers, signal });
      await body.cancel();
      if (status === 401) return 'refused';
      if (status === 403 || status === 404) return 'hidden';
      return status === 200 ? 'works' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  /** After the browser has deleted everything. If nobody has asked for the key, nothing needs it. */
  async saveAgain(): Promise<void> {
    if (this.#key) await platform.saveKeyAgain?.(this.#folder, await this.#key);
  }

  /** Whoever has no logins needs no key. After an error, the next one tries again. */
  #open(): Promise<CryptoKey> {
    this.#key ??= platform.openKey(this.#folder).catch((error) => {
      this.#key = undefined;
      throw error;
    });
    return this.#key;
  }
}

const imported = (key: Uint8Array<ArrayBuffer>) => crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);

async function encrypt(key: CryptoKey, data: Uint8Array<ArrayBuffer>, additionalData: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(IV));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, data);
  const result = new Uint8Array(IV + encrypted.byteLength);
  result.set(iv);
  result.set(new Uint8Array(encrypted), IV);
  return result;
}

async function decrypt(key: CryptoKey, data: Uint8Array<ArrayBuffer>, additionalData: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  const iv = data.subarray(0, IV);
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData }, key, data.subarray(IV)));
  } catch {
    // The browser's own error has no text.
    throw new Error('they were written with another key, or they are damaged');
  }
}
