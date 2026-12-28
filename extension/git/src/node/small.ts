// Small parts of Node's modules `url`, `util`, `timers` and `querystring`, and packages that have nothing to do here.

/** `file:///workspaces/shop` is /workspaces/shop. */
export const fileURLToPath = (url: string | URL) => decodeURIComponent(new URL(url).pathname);

export function inherits(child: { prototype: object }, parent: { prototype: object }): void {
  Object.setPrototypeOf(child.prototype, parent.prototype);
}

export const setImmediate = (callback: () => void) => queueMicrotask(callback);
export const parse = (query: string) => Object.fromEntries(new URLSearchParams(query));

const { TextDecoder, TextEncoder } = globalThis;
export { TextDecoder, TextEncoder };

/** `which` looks for git.exe on Windows. */
export default function which(name: string): never {
  throw new Error(`There is no ${name}`);
}
