// Where the key of the logins comes from: 32 bytes from a password, from a passkey, or from nowhere. In base64.

import type { LoginProtection } from '@cauldron/api-client';

const LENGTH = 32;
/** What OWASP recommends for PBKDF2 with SHA-256 is 600,000. Somebody waits for this once a day, for less than a second. */
const ROUNDS = 2_000_000;
/** What the key is for. A passkey could be used for something else as well one day. */
const USE = new TextEncoder().encode('cauldron logins 1');

type Bytes = Uint8Array<ArrayBuffer>;
const random = (length: number): Bytes => crypto.getRandomValues(new Uint8Array(length));
export const toText = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
export const toBytes = (text: string): Bytes => Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));

export interface NewKey {
  protection: LoginProtection;
  key: string;
}

/** A person has changed their mind. */
export class Cancelled extends Error {}

export const randomKey = (): string => toText(random(LENGTH));

export const byBrowser: LoginProtection = { kind: 'browser', salt: '', rounds: 0, credential: '' };

// --- Passwords

export async function newPassword(password: string, rounds = ROUNDS): Promise<NewKey> {
  const protection: LoginProtection = { kind: 'password', salt: toText(random(16)), rounds, credential: '' };
  return { protection, key: await fromPassword(password, protection) };
}

export async function fromPassword(password: string, { salt, rounds }: LoginProtection): Promise<string> {
  // The same letter can be written in two ways, and that depends on the keyboard.
  const typed = new TextEncoder().encode(password.normalize('NFKC'));
  const from = await crypto.subtle.importKey('raw', typed, 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: toBytes(salt), iterations: rounds }, from, LENGTH * 8);
  return toText(new Uint8Array(bits));
}

// --- Passkeys

/** What a passkey returns, with its extension `prf`: the same bytes each time, and nobody else can make them. */
interface Prf {
  prf?: { enabled?: boolean; results?: { first: ArrayBuffer } };
}

/** Asks the person to make a passkey. Fails if it is one that cannot keep a key. */
export async function newPasskey(signal: AbortSignal): Promise<NewKey> {
  const salt = random(LENGTH);
  const made = await cancellable(navigator.credentials.create({
    signal,
    publicKey: {
      challenge: random(LENGTH),
      rp: { name: 'Cauldron' },
      user: { id: random(16), name: 'Logins and variables', displayName: 'Logins and variables' },
      pubKeyCredParams: [-7, -257].map((alg) => ({ type: 'public-key', alg })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      extensions: { prf: { eval: { first: salt } } } as AuthenticationExtensionsClientInputs,
    },
  }));
  const { prf } = made.getClientExtensionResults() as Prf;
  if (!prf?.enabled) throw new Error('This passkey cannot keep a key. Please try another place for it, such as Apple’s Passwords or a security key.');
  const protection: LoginProtection = { kind: 'passkey', salt: toText(salt), rounds: 0, credential: toText(new Uint8Array(made.rawId)) };
  // Some only return it when they are used.
  return { protection, key: prf.results ? await fromSecret(prf.results.first) : await fromPasskey(protection, signal) };
}

export async function fromPasskey({ salt, credential }: LoginProtection, signal: AbortSignal): Promise<string> {
  const used = await cancellable(navigator.credentials.get({
    signal,
    publicKey: {
      challenge: random(LENGTH),
      allowCredentials: [{ type: 'public-key', id: toBytes(credential) }],
      userVerification: 'required',
      extensions: { prf: { eval: { first: toBytes(salt) } } } as AuthenticationExtensionsClientInputs,
    },
  }));
  const { prf } = used.getClientExtensionResults() as Prf;
  if (!prf?.results) throw new Error('This passkey has returned no key.');
  return fromSecret(prf.results.first);
}

async function fromSecret(secret: ArrayBuffer): Promise<string> {
  const from = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: USE }, from, LENGTH * 8);
  return toText(new Uint8Array(bits));
}

async function cancellable(credential: Promise<Credential | null>): Promise<PublicKeyCredential> {
  try {
    return (await credential) as PublicKeyCredential;
  } catch (error) {
    // Browsers do not say whether somebody has cancelled it or was too slow.
    if ((error as Error).name === 'NotAllowedError' || (error as Error).name === 'AbortError') throw new Cancelled();
    throw error;
  }
}
