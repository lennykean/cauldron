// The addresses of published ports, as people write and read them.

/** `http://localhost:8080/` is `localhost:8080`, and other pages keep their path. */
export function shortAddress(address: string): string {
  const { host, pathname, search, hash } = new URL(address);
  const rest = pathname + search + hash;
  return host + (rest === '/' ? '' : rest);
}

/**
 * Reads `localhost:8080`, `8080`, `:8080/login`, a whole address, and also `/login`, which stays at the
 * current one. Undefined if it is none of them.
 */
export function readAddress(text: string, current: string): string | undefined {
  const wanted = text.trim();
  if (!wanted || /\s/.test(wanted)) return undefined;
  if (/^[/?#]/.test(wanted)) return new URL(wanted, current).href;
  if (/^:?\d+(?![^/?#])/.test(wanted)) return URL.parse(`http://localhost:${wanted.replace(':', '')}`)?.href;
  return URL.parse(/^https?:\/\//i.test(wanted) ? wanted : `http://${wanted}`)?.href;
}
