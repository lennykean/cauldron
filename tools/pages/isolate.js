// Only the directory containing this script. A controlled page can request files anywhere.
const scope = self.registration.scope;
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', event => {
  const { request } = event;
  if (request.method !== 'GET' || !request.url.startsWith(scope) || request.cache === 'only-if-cached') return;
  const path = new URL(request.url).pathname;
  if (/%2f|%5c/i.test(path) || request.headers.has('range')) return;
  event.respondWith(isolate(request));
});

async function isolate(request) {
  // Stable filenames include the kernel and VS Code. Revalidate them on each visit.
  const response = await fetch(request, {
    cache: request.cache === 'default' ? 'no-cache' : request.cache,
    redirect: 'manual',
  });
  if (response.status !== 200 || response.type !== 'basic' || !response.url.startsWith(scope)) return response;

  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
  if (request.mode === 'navigate') {
    headers.append('Content-Security-Policy', "frame-ancestors 'self'");
    headers.set('Permissions-Policy', 'focus-without-user-activation=(self)');
    headers.set('Referrer-Policy', 'same-origin');
  }
  if (new URL(response.url).pathname.endsWith('.wasm')) headers.set('Content-Type', 'application/wasm');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
