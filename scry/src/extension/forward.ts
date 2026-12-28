// The page between Scry and the service worker: see helper.ts.

import { DATA, QUESTIONS, type Progress, type Question, type Reminder, type ToScry } from './helper.ts';

/** Chrome ends a service worker after 30 seconds without a message, and a site can need longer to answer. */
const REMIND = 20_000;
const TRY_AGAIN = 100;

/** Passes on what Scry asks the service worker, for as long as this page is open. */
export function forwardToServiceWorker(): void {
  const questions = new BroadcastChannel(QUESTIONS);
  /** If the service worker ends, the next one gets these. */
  const waiting = new Map<string, Question>();
  /** These end with it. Otherwise a site could get the same order twice. */
  const begun = new Set<string>();
  let port: chrome.runtime.Port | undefined;

  const send = (message: Question | Reminder) => (port ??= connect()).postMessage(message);

  function connect(): chrome.runtime.Port {
    const port = chrome.runtime.connect({ name: QUESTIONS });
    port.onMessage.addListener(({ op, id }: Progress) => {
      waiting.delete(id);
      if (op === 'begun') begun.add(id);
      else begun.delete(id);
    });
    port.onDisconnect.addListener(disconnected);
    return port;
  }

  /** The service worker has ended. It starts again when somebody connects. */
  function disconnected(): void {
    port = undefined;
    // Only for a moment, or everything that Scry loads would also come here.
    const data = new BroadcastChannel(DATA);
    for (const id of begun) data.postMessage({ op: 'broken', id } satisfies ToScry);
    data.close();
    begun.clear();
    setTimeout(() => waiting.forEach((question) => send(question)), TRY_AGAIN);
  }

  questions.onmessage = ({ data }: MessageEvent<Question>) => {
    waiting.set(data.id, data);
    send(data);
  };
  setInterval(() => {
    if (waiting.size || begun.size) send({ op: 'stay' });
  }, REMIND);
}
