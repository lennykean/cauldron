// What a web server has to send for the origins of previews, such as http://8080.cauldron.localhost:2739.
// The apps are not among it. They come from the service worker, and this is how it gets there.
// For Node. server/serve.ts uses it, and so can a development server.

import { readFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';

export interface PreviewFile {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface PreviewVisit {
  pathname: string;
  /** Of the request. */
  headers: IncomingHttpHeaders;
  /** The origin of the page with the machine, such as `http://cauldron.localhost:2739`. */
  home: string;
}

const SCRIPTS = new Map<string, string>();

/** The scripts have no imports, so they work as soon as their types are gone. */
function readScript(name: string): string {
  let script = SCRIPTS.get(name);
  if (script === undefined) {
    // Node says that this function may still change, which nobody who starts the server can use.
    const { emitWarning } = process;
    process.emitWarning = () => {};
    script = stripTypeScriptTypes(readFileSync(new URL(`src/${name}.ts`, import.meta.url), 'utf8'));
    process.emitWarning = emitWarning;
    SCRIPTS.set(name, script);
  }
  return script;
}

/** `data` is for the script. */
const page = (title: string, body: string, script: string, data = '') => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>${title}</title>
<style>:root { color-scheme: light dark } body { font: 14px/1.5 system-ui, sans-serif; margin: 40px; text-align: center }</style>
<body${data}>${body}<script src="/.cauldron/${script}.js"></script>
`;

/** Every address of a preview gets an answer here, and nearly all get the page that installs the service worker. */
export function previewFile({ pathname, headers: given, home }: PreviewVisit): PreviewFile {
  const isWorker = given['service-worker'] === 'script';
  /** The browser wants to show a page, and not only to load something for one. */
  const isPage = given['sec-fetch-mode'] === 'navigate';
  const file = (status: number, type: string, body: string, headers: Record<string, string> = {}): PreviewFile => ({
    status,
    body,
    headers: {
      'Content-Type': `${type}; charset=utf-8`,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      // The page with the machine can only show frames that agree to both.
      'Cross-Origin-Embedder-Policy': 'credentialless',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      ...headers,
    },
  });
  // In Chrome, a service worker can only read the cookies for addresses that begin with that of its
  // own script. So the script is at `/`. An app cannot have another one.
  if (isWorker && pathname === '/') return file(200, 'text/javascript', readScript('worker'), { Vary: 'Service-Worker' });
  if (isWorker) return file(404, 'text/plain', 'Apps cannot have service workers here\n');
  const [, name] = /^\/\.cauldron\/(page|frame|boot)\.js$/.exec(pathname) ?? [];
  if (name) return file(200, 'text/javascript', readScript(name));
  if (pathname === '/.cauldron/frame') {
    return file(200, 'text/html', page('Cauldron', '', 'frame'), { 'Content-Security-Policy': `frame-ancestors ${home}` });
  }
  const isOurs = pathname.startsWith('/.cauldron/');
  // The browser writes both, and pages cannot. Whatever else sends them gets no HTML of its own into the page.
  const mark = (name: string) => /^[a-z?0-9-]+$/.exec(String(given[name] ?? ''))?.[0] ?? '';
  const sender = mark('sec-fetch-site') || 'unknown';
  const click = mark('sec-fetch-user');
  // The service worker answers this visit. It only wants to know who has sent the user, which the browser does not tell it.
  if (given['service-worker-navigation-preload'] && !isOurs) {
    return file(204, 'text/plain', '', { 'Cache-Control': 'no-store', 'Cauldron-Sender': sender, 'Cauldron-Click': click });
  }
  if (isPage && !isOurs) return file(200, 'text/html', page('Opening the preview', '<noscript>Previews need JavaScript.</noscript>', 'boot', ` data-sender="${sender}" data-click="${click}"`), { 'Cache-Control': 'no-store', Vary: 'Service-Worker' });
  return file(isOurs ? 404 : 503, 'text/plain', isOurs ? 'There is no such file\n' : 'This address only works in a browser that has Cauldron open\n');
}
