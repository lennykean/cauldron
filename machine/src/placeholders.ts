// Addresses that stand for names outside, while cauldron-bridge is off.
//
// A browser does not say which address a name has. But a program asks for one
// before it connects, and Cauldron needs the name: Scry fetches by name, and
// "This app tried to reach api.stripe.com" says more than a number. So each name
// gets an address of its own. When a program connects there, it leads back to
// the name.
//
// The addresses are from 198.18.0.0/15. That range is for testing network
// devices, and nothing on the internet has such an address.

import { parseAddress } from './addresses.ts';

const FIRST = 0xc6120000; // 198.18.0.0
const SIZE = 0x20000;

/** Scry's own address. Containers reach it by the name `scry`. */
export const SCRY_ADDRESS = '198.18.0.1';
/** The places before this one are for Cauldron itself. */
const FIRST_NAME = 16;
/** How many new names one container can bring. Otherwise it could take the places of names that others still use. */
const SHARE = SIZE / 8;

export interface SavedPlaceholders {
  names: string[];
  oldest: number;
  shares: [container: string, share: number][];
}

export class Placeholders {
  readonly #places = new Map<string, number>();
  readonly #names: string[] = [];
  /** Where the next name goes once all places are taken. */
  #oldest = 0;
  /** How many names each container has brought. */
  readonly #shares = new Map<string, number>();

  /** For a moment of the machine. */
  save(): SavedPlaceholders {
    return { names: [...this.#names], oldest: this.#oldest, shares: [...this.#shares] };
  }

  /** Programs may have kept an address, so it has to lead to the same name again. */
  restore({ names, oldest, shares }: SavedPlaceholders): void {
    this.#names.splice(0, Infinity, ...names);
    this.#oldest = oldest;
    this.#places.clear();
    names.forEach((name, place) => this.#places.set(name, place));
    this.#shares.clear();
    for (const [container, share] of shares) this.#shares.set(container, share);
  }

  /** Null if `container` has asked for far too many names. */
  addressOf(name: string, container = ''): string | null {
    const plain = name.replace(/\.$/, '').toLowerCase();
    let place = this.#places.get(plain);
    if (place === undefined) {
      const share = this.#shares.get(container) ?? 0;
      if (share >= SHARE) return null;
      this.#shares.set(container, share + 1);
      place = this.#add(plain);
    }
    const address = FIRST + FIRST_NAME + place;
    return [address >>> 24, (address >>> 16) & 255, (address >>> 8) & 255, address & 255].join('.');
  }

  #add(name: string): number {
    const isFull = this.#names.length === SIZE - FIRST_NAME;
    const place = isFull ? this.#oldest++ % this.#names.length : this.#names.length;
    if (isFull) this.#places.delete(this.#names[place]!);
    this.#names[place] = name;
    this.#places.set(name, place);
    return place;
  }

  /** The name that an address stands for. Null if it is an ordinary address. */
  nameOf(address: string): string | null {
    const bytes = parseAddress(address);
    if (bytes?.length !== 4) return null;
    const place = bytes.reduce((value, byte) => value * 256 + byte, 0) - FIRST - FIRST_NAME;
    return this.#names[place] ?? null;
  }
}
