// The answers to Linux's calls in a window without a container. A program can begin there, and hears that there is no
// container as soon as it wants files, other programs or the network.

import { explain } from './failures.ts';
import { now, wait } from './natives.ts';
import { decodeUtf8, encode } from './text.ts';

const ENXIO = -6;
const OPEN_ITSELF = 0x1000; // AT_EMPTY_PATH
const REGULAR_FILE = 0o100644;
const FIELD = 65;

/** `texts` gets what the program writes to its standard output and error. */
export function makeAnswers(bytes: Uint8Array<ArrayBuffer>, texts: MessagePort | undefined): (number: number, values: readonly number[]) => number {
  explain(ENXIO, 'there is no container in this window');
  const view = new DataView(bytes.buffer);
  const nobody = new Int32Array(new SharedArrayBuffer(4));
  const putText = (at: number, text: string): void => bytes.set(encode(`${text}\0`), at);
  const isOutput = (fd: number): boolean => fd === 1 || fd === 2;

  return (number, [a = 0, b = 0, c = 0, d = 0]) => {
    switch (number) {
      case 17: // getcwd
        putText(a, '/');
        return 2;
      case 64: // write
        if (!isOutput(a)) return ENXIO;
        texts?.postMessage(decodeUtf8(bytes, b, b + c));
        return c;
      case 79: // newfstatat, which the program asks to know what its output is
        if (!isOutput(a) || !(d & OPEN_ITSELF)) return ENXIO;
        bytes.fill(0, c, c + 128);
        view.setUint32(c + 16, REGULAR_FILE, true);
        return 0;
      case 101: // nanosleep
        wait(nobody, 0, 0, Number(view.getBigInt64(a, true)) * 1000 + Number(view.getBigInt64(a + 8, true)) / 1e6);
        return 0;
      case 113: { // clock_gettime
        const time = now();
        view.setBigInt64(b, BigInt(Math.floor(time / 1000)), true);
        view.setBigInt64(b + 8, BigInt(Math.floor((time % 1000) * 1e6)), true);
        return 0;
      }
      case 160: // uname
        ['Linux', 'cauldron', '6.0.0', '#1', 'aarch64', ''].forEach((text, index) => putText(a + index * FIELD, text));
        return 0;
      case 172: // getpid
        return 1;
      case 173: case 174: case 175: case 176: case 177: // getppid, and the numbers of the user
        return 0;
      default:
        return ENXIO;
    }
  };
}
