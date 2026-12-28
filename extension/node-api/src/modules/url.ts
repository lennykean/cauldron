// `url`

const { URL: Url, URLSearchParams: Parameters } = globalThis;
export { Url as URL, Parameters as URLSearchParams };

export function fileURLToPath(url: string | URL): string {
  const { protocol, pathname } = new Url(url);
  if (protocol !== 'file:') throw Object.assign(new TypeError('The URL must be of scheme file'), { code: 'ERR_INVALID_URL_SCHEME' });
  return decodeURIComponent(pathname);
}

export function pathToFileURL(path: string): URL {
  const url = new Url('file:///');
  url.pathname = path.replace(/[%\\\n\r\t?#]/g, encodeURIComponent);
  return url;
}

export interface LegacyUrl {
  protocol: string | null;
  slashes: boolean | null;
  auth: string | null;
  host: string | null;
  hostname: string | null;
  port: string | null;
  pathname: string | null;
  search: string | null;
  query: unknown;
  hash: string | null;
  path: string | null;
  href: string;
}

/** Node's old way. It also takes parts of URLs. */
export function parse(text: string, parseQuery = false): LegacyUrl {
  const [, protocol = null, slashes, authority, pathname = null, search = null, hash = null] = /^([a-z][\w+.-]*:)?(\/\/)?((?<=\/\/)[^/?#]*)?([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(text) ?? [];
  const at = authority?.lastIndexOf('@') ?? -1;
  const host = authority?.slice(at + 1) ?? null;
  const [, hostname = null, port = null] = /^(.*?)(?::(\d+))?$/.exec(host ?? '') ?? [];
  const query = search?.slice(1) ?? null;
  return {
    protocol: protocol?.toLowerCase() ?? null,
    slashes: slashes ? true : null,
    auth: at >= 0 ? decodeURIComponent(authority!.slice(0, at)) : null,
    host,
    hostname: host === null ? null : hostname,
    port,
    pathname: pathname || (host ? '/' : null),
    search,
    query: parseQuery ? Object.fromEntries(new Parameters(query ?? '')) : query,
    hash,
    path: `${pathname || (host ? '/' : '')}${search ?? ''}` || null,
    href: text,
  };
}

export function format(url: URL | Partial<LegacyUrl> | string): string {
  if (typeof url === 'string') return url;
  if (url instanceof Url) return url.href;
  const { protocol, slashes, auth, host, hostname, port, pathname = '', search, query, hash } = url as Partial<LegacyUrl>;
  const authority = host ?? (hostname ? `${hostname}${port ? `:${port}` : ''}` : '');
  const start = protocol ? `${protocol.replace(/:?$/, ':')}` : '';
  const text = search ?? (query && typeof query === 'object' ? `?${new Parameters(query as Record<string, string>)}` : '');
  return `${start}${slashes || authority ? '//' : ''}${auth ? `${auth}@` : ''}${authority}${pathname ?? ''}${text ?? ''}${hash ?? ''}`;
}

export const resolve = (from: string, to: string) => new Url(to, new Url(from, 'resolve://')).href.replace(/^resolve:(\/\/)?/, '');
export const domainToASCII = (domain: string) => new Url(`http://${domain}`).hostname;
export const domainToUnicode = domainToASCII;
export const urlToHttpOptions = ({ protocol, hostname, port, pathname, search, href, hash, username, password }: URL) => ({
  protocol, hostname, hash, search, pathname, path: `${pathname}${search}`, href, ...(port ? { port: Number(port) } : {}), ...(username ? { auth: `${username}:${password}` } : {}),
});

export default { URL: Url, URLSearchParams: Parameters, fileURLToPath, pathToFileURL, parse, format, resolve, domainToASCII, domainToUnicode, urlToHttpOptions };
