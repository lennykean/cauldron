// The service worker for packs. It gives them an address.
//
// Chrome keeps the machine code that V8 makes of a wasm module, also for the next visit. But it only does that for
// a module that was fetched, and not for bytes in memory. So packs-browser.ts fetches packs, and this answers
// from Cache Storage. Chrome puts the machine code there too, next to the pack.
//
// Only packs-worker.ts is in its scope. So no other request comes by here, and none waits for it.

/** What a service worker has. The types for them do not go together with those of pages. */
interface ServiceWorker {
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
  addEventListener(type: string, handler: (event: ServiceEvent) => void): void;
}
interface ServiceEvent {
  waitUntil(promise: Promise<unknown>): void;
  request: Request;
  respondWith(response: Response | Promise<Response>): void;
}

const service = self as unknown as ServiceWorker;
const SCRIPT = self.location.href;
const FOLDER = new URL('packs/', SCRIPT).href;

const find = async (request: Request): Promise<Response> => (await caches.match(request)) ?? new Response(null, { status: 404 });

service.addEventListener('install', (event) => event.waitUntil(service.skipWaiting()));
// On the first visit, the machine has started before this was here.
service.addEventListener('activate', (event) => event.waitUntil(service.clients.claim()));
service.addEventListener('fetch', (event) => {
  const { url } = event.request;
  if (url.startsWith(FOLDER)) event.respondWith(find(event.request));
  // Somebody wants to know whether this is here. The server would answer with this script.
  else if (url === SCRIPT) event.respondWith(new Response(null, { headers: { 'x-packs': 'here' } }));
});
