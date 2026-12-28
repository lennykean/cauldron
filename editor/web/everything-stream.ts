/// <reference lib="webworker" />
// Gives a stream of the page to the browser as a download. There is no other way in all browsers that needs neither the
// whole file in memory nor its size on the disk a second time. A page has a service worker for this, everything-download.ts,
// and the extension uses the one that it has anyway.
import type { AboutDownload, Download } from './everything-messages.ts';

/** Without a message, browsers stop a service worker after 30 seconds. */
const STAY_AWAKE = 10_000;

/** The browser may still have an older service worker that cannot report read errors. Watch the
 * incoming stream here too. Only the service worker knows when the browser has received it all. */
export function offerDownload(service: ServiceWorker, download: Download, report: (message: AboutDownload) => void): void {
  const { port1, port2 } = new MessageChannel();
  const ready = Promise.withResolvers<void>();
  let finished = false;
  const tell = (message: AboutDownload) => {
    if (finished) return;
    if (message === 'ready') ready.resolve();
    else {
      finished = true;
      clearInterval(awake);
      port1.close();
    }
    report(message);
  };
  const stream = observed(download.stream, (outcome) => {
    if (typeof outcome === 'object') tell(outcome);
  }, ready.promise);
  service.postMessage({ ...download, stream, reportErrors: true } satisfies Download, [port2, stream as unknown as Transferable]);
  const awake = setInterval(() => service.postMessage('stay'), STAY_AWAKE);
  port1.onmessage = ({ data }: MessageEvent<AboutDownload>) => tell(data);
}

export function passDownloads(worker: ServiceWorkerGlobalScope): void {
  const downloads = new Map<string, Download & { port: MessagePort }>();

  worker.addEventListener('message', ({ data, ports }) => {
    // The page says something from time to time, so that the browser does not stop this worker.
    if (!data?.stream) return;
    const download = data as Download;
    downloads.set(download.address, { ...download, port: ports[0]! });
    ports[0]!.postMessage('ready' satisfies AboutDownload);
  });

  worker.addEventListener('fetch', (event) => {
    const download = downloads.get(event.request.url);
    if (!download) return;
    downloads.delete(event.request.url);
    const { name, stream, port, reportErrors } = download;
    const body = observed(stream, (outcome) => {
      port.postMessage(typeof outcome === 'object' && !reportErrors ? 'cancelled' : outcome);
    });
    event.respondWith(new Response(body, { headers: { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${name}"` } }));
  });
}

/** The stream can fail after the worker has handed it to the next one. Reject the read as well
 * as telling the page, so the browser never takes an incomplete file for a complete one. */
function observed(stream: ReadableStream<Uint8Array>, tell: (outcome: Exclude<AboutDownload, 'ready'>) => void, ready?: Promise<void>): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    start: () => ready,
    async pull(controller) {
      const { value, done } = await reader.read().catch((error: unknown) => {
        const text = error instanceof Error || error instanceof DOMException ? error.message || error.name : String(error);
        if (!cancelled) tell({ type: 'problem', text });
        throw error;
      });
      // Cancelling also finishes a pending read.
      if (cancelled) return;
      if (!done) return controller.enqueue(value);
      controller.close();
      tell('done');
    },
    async cancel(reason) {
      cancelled = true;
      tell('cancelled');
      await reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
}
