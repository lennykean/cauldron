// URL routing (http://scry/https/<site>/<path> and plain http:// on port 80),
// redirect Location rewriting, and package index link rewriting (npm, pip).

import { getHeader, type RequestHead } from './http.ts';

export type TargetResult =
  | { kind: 'connect'; target: string }
  | { kind: 'upstream'; url: URL; viaScryPrefix: boolean; embeddedAuth?: string }
  | { kind: 'error'; status: number; message: string };

const SCRY_HOSTS = new Set(['scry', 'scry:80']);

function parseScryPath(pathAndQuery: string): TargetResult {
  const match = pathAndQuery.match(/^\/(https|http)\/([^/?#]+)(.*)$/);
  if (!match) {
    return {
      kind: 'error',
      status: 400,
      message: 'Scry expects http://scry/https/<host>/<path> or plain http://<host>/<path> on port 80.',
    };
  }
  const scheme = match[1]!;
  const authority = match[2]!;
  const rest = match[3] || '/';
  const normalizedRest = rest.startsWith('/') || rest.startsWith('?') ? rest : `/${rest}`;
  try {
    const url = new URL(`${scheme}://${authority}${normalizedRest}`);
    let embeddedAuth: string | undefined;
    if (url.username || url.password) {
      const user = decodeURIComponent(url.username);
      const pass = decodeURIComponent(url.password);
      embeddedAuth = 'Basic ' + btoa(`${user}:${pass}`);
      url.username = '';
      url.password = '';
    }
    return { kind: 'upstream', url, viaScryPrefix: true, embeddedAuth };
  } catch {
    return { kind: 'error', status: 400, message: 'Invalid target URL.' };
  }
}

/**
 * Resolves an incoming HTTP/1.1 request head into an upstream target URL or an immediate error.
 */
export function parseScryTarget(request: RequestHead, allowNon80Http = false): TargetResult {
  if (request.method.toUpperCase() === 'CONNECT') {
    return { kind: 'connect', target: request.target };
  }

  const hostHeader = (getHeader(request.headers, 'host') ?? '').trim().toLowerCase();

  // Absolute-form request target (e.g., when a tool uses http_proxy=http://scry)
  if (/^https?:\/\//i.test(request.target)) {
    let parsed: URL;
    try {
      parsed = new URL(request.target);
    } catch {
      return { kind: 'error', status: 400, message: 'Invalid request URL.' };
    }
    if (parsed.protocol === 'https:') {
      return {
        kind: 'error',
        status: 403,
        message: 'Direct HTTPS proxy requests are not supported. Use http://scry/https/<host>/<path> or turn on cauldron-bridge.',
      };
    }
    if (SCRY_HOSTS.has(parsed.host.toLowerCase())) {
      return parseScryPath(parsed.pathname + parsed.search);
    }
    const port = parsed.port ? Number(parsed.port) : 80;
    if (port !== 80 && !allowNon80Http) {
      return {
        kind: 'error',
        status: 403,
        message: `Plain HTTP is only supported on port 80 (got port ${port}). Turn on cauldron-bridge for other ports.`,
      };
    }
    return { kind: 'upstream', url: parsed, viaScryPrefix: false };
  }

  // Origin-form request target ("/...")
  if (!request.target.startsWith('/')) {
    return { kind: 'error', status: 400, message: 'Unsupported request target.' };
  }
  if (!hostHeader) {
    return { kind: 'error', status: 400, message: 'Missing Host header.' };
  }

  if (SCRY_HOSTS.has(hostHeader)) {
    return parseScryPath(request.target);
  }

  // Plain HTTP request to an outside host (e.g. apt connecting to deb.debian.org:80)
  let parsed: URL;
  try {
    parsed = new URL(`http://${hostHeader}${request.target}`);
  } catch {
    return { kind: 'error', status: 400, message: 'Invalid Host header or request path.' };
  }
  const port = parsed.port ? Number(parsed.port) : 80;
  if (port !== 80 && !allowNon80Http) {
    return {
      kind: 'error',
      status: 403,
      message: `Plain HTTP is only supported on port 80 (got port ${port}). Turn on cauldron-bridge for other ports.`,
    };
  }
  return { kind: 'upstream', url: parsed, viaScryPrefix: false };
}

/**
 * Rewrites a 3xx Location header so the container tool follows the redirect through Scry.
 */
export function rewriteLocation(
  rawLocation: string,
  upstreamUrl: URL,
  viaScryPrefix: boolean,
): { rewritten: string; resolvedUrl: URL } | { error: string } {
  let resolvedUrl: URL;
  try {
    resolvedUrl = new URL(rawLocation, upstreamUrl);
  } catch {
    return { error: 'Invalid redirect Location header' };
  }
  if (resolvedUrl.protocol !== 'http:' && resolvedUrl.protocol !== 'https:') {
    return { error: `Refused redirect to unsupported scheme ${resolvedUrl.protocol}` };
  }

  if (resolvedUrl.protocol === 'https:') {
    return {
      resolvedUrl,
      rewritten: `http://scry/https/${resolvedUrl.host}${resolvedUrl.pathname}${resolvedUrl.search}${resolvedUrl.hash}`,
    };
  }

  // http:// target
  const port = resolvedUrl.port ? Number(resolvedUrl.port) : 80;
  if (viaScryPrefix || port !== 80) {
    return {
      resolvedUrl,
      rewritten: `http://scry/http/${resolvedUrl.host}${resolvedUrl.pathname}${resolvedUrl.search}${resolvedUrl.hash}`,
    };
  }
  return {
    resolvedUrl,
    rewritten: resolvedUrl.href,
  };
}

export type IndexRewriteKind = 'npm' | 'pypi-json' | 'pypi-html';

/**
 * Heuristic before sending the request: might the response need index URL rewriting?
 * When true, Scry strips unsupported encodings (br/zstd) from Accept-Encoding so
 * DecompressionStream can decode gzip/deflate cleanly if rewriting is needed.
 */
export function mightRewriteIndex(
  upstreamUrl: URL,
  acceptHeader: string | undefined,
  npmHosts: ReadonlySet<string>,
): boolean {
  const host = upstreamUrl.hostname.toLowerCase();
  const accept = (acceptHeader ?? '').toLowerCase();
  if (npmHosts.has(host)) return true;
  if (accept.includes('vnd.npm.install')) return true;
  if (accept.includes('vnd.pypi.simple')) return true;
  if (host === 'pypi.org' || upstreamUrl.pathname.startsWith('/simple/')) return true;
  return false;
}

/**
 * Determines after response headers arrive whether this response body should have
 * its https:// package download links rewritten to http://scry/https/...
 */
export function detectIndexRewrite(
  upstreamUrl: URL,
  contentType: string | undefined,
  npmHosts: ReadonlySet<string>,
): IndexRewriteKind | null {
  const ct = (contentType ?? '').toLowerCase();
  const host = upstreamUrl.hostname.toLowerCase();

  if (ct.includes('application/vnd.pypi.simple.v1+json')) return 'pypi-json';
  if (ct.includes('application/vnd.pypi.simple.v1+html')) return 'pypi-html';
  if (ct.includes('text/html') && (host === 'pypi.org' || upstreamUrl.pathname.startsWith('/simple/'))) {
    return 'pypi-html';
  }
  if (ct.includes('application/vnd.npm.install-v1+json')) return 'npm';
  if (ct.includes('application/json') && npmHosts.has(host)) return 'npm';
  return null;
}

function toScryHttps(url: string): string {
  return url.startsWith('https://') ? `http://scry/https/${url.slice('https://'.length)}` : url;
}

/**
 * Rewrites download URLs inside an npm packument (dist.tarball) or PyPI Simple index
 * (PEP 691 JSON `files[*].url` or HTML `<a href="https://...">`).
 */
export function rewriteIndexBody(kind: IndexRewriteKind, text: string): string {
  if (kind === 'npm') {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return text;
    }
    if (!data || typeof data !== 'object') return text;
    const root = data as Record<string, unknown>;
    let changed = false;

    const rewriteDist = (obj: unknown): void => {
      if (!obj || typeof obj !== 'object') return;
      const dist = (obj as Record<string, unknown>)['dist'];
      if (dist && typeof dist === 'object') {
        const d = dist as Record<string, unknown>;
        if (typeof d['tarball'] === 'string' && d['tarball'].startsWith('https://')) {
          d['tarball'] = toScryHttps(d['tarball']);
          changed = true;
        }
      }
    };

    rewriteDist(root);
    const versions = root['versions'];
    if (versions && typeof versions === 'object') {
      for (const ver of Object.values(versions as Record<string, unknown>)) {
        rewriteDist(ver);
      }
    }
    return changed ? JSON.stringify(root) : text;
  }

  if (kind === 'pypi-json') {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return text;
    }
    if (!data || typeof data !== 'object') return text;
    const files = (data as Record<string, unknown>)['files'];
    if (!Array.isArray(files)) return text;
    let changed = false;
    for (const entry of files) {
      if (entry && typeof entry === 'object') {
        const f = entry as Record<string, unknown>;
        if (typeof f['url'] === 'string' && f['url'].startsWith('https://')) {
          f['url'] = toScryHttps(f['url']);
          changed = true;
        }
      }
    }
    return changed ? JSON.stringify(data) : text;
  }

  // pypi-html: rewrite href="https://..." and href='https://...'
  return text.replace(
    /(<a\b[^>]*?\bhref=)(["'])https:\/\/([^"']*)\2/gi,
    (_m, prefix: string, quote: string, rest: string) => `${prefix}${quote}http://scry/https/${rest}${quote}`,
  );
}
