// Connects a test with the engine inside of the page. So it can ask for what the page does not show, and
// docker.ts lets the `docker` command of this PC use the containers of the page.
import type { Page, Target } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { untilStarted } from '../../editor/tests/harness.mjs';

/** Messages have to be text on their way between Node and the page. */
interface Packed {
  text: string;
  /** The `data` of the message in base64. JSON cannot have it. */
  data?: string;
}

let ports = 0;

/**
 * A port to the engine, as in core/web/cauldron.ts. This works like another window of Cauldron: the engine
 * belongs to one of them, and gives ports to the others. With `canAnswer`, it speaks for the person.
 */
export async function portOf(page: Page, canAnswer = false): Promise<MessagePort> {
  const browser = page.browser();
  const closed = () => page.isClosed() || !browser.connected;
  if (closed()) throw new Error('The page is closed');
  // A page that has just been loaded starts it a moment later.
  const isEngine = (target: Target) => target.type() === 'shared_worker';
  const windows = await browser.waitForTarget(isEngine, { timeout: 20_000 }).catch(() => undefined);
  if (!windows) throw new Error('This page has no engine');
  const name = `story${++ports}`;
  const { port1: near, port2: far } = new MessageChannel();
  let gone = false;
  const close = () => { gone = true; far.close(); };
  try {
    await page.exposeFunction(`${name}Receive`, ({ text, data }: Packed) => {
      far.postMessage({ ...JSON.parse(text), ...(data !== undefined && { data: new Uint8Array(Buffer.from(data, 'base64')) }) });
    });
    await page.exposeFunction(`${name}Gone`, close);
    // Right after a reload, the worker of the windows can still lead to the engine of the page before. A window hears of
    // the new one and connects again. This one has to try again, or it would wait for its answers forever.
    await untilStarted(page, 'an engine to take the connection', () => closed() || page.evaluate(connect, name, windows.url(), canAnswer));
    if (gone || closed()) throw new Error('The connection to the page closed during setup');
  } catch (error) {
    close();
    throw error;
  }
  // The page can report a lost engine, but cannot call Gone after it has closed itself.
  page.on('close', close);
  browser.on('disconnected', close);
  far.addEventListener('close', () => {
    page.off('close', close);
    browser.off('disconnected', close);
  });
  far.onmessage = ({ data: { data, ...message } }) => {
    const packed: Packed = { text: JSON.stringify(message), ...(data && { data: Buffer.from(data).toString('base64') }) };
    // If the page is gone, so is the engine, and nobody waits for an answer.
    page.evaluate((name, packed) => (globalThis as any)[`${name}Send`](packed), name, packed).catch(() => {});
  };
  return near as unknown as MessagePort;
}

/** Runs in the page, and returns false if no engine has taken the port. What a window does is in editor/web/windows.ts and core/web/presence.ts. */
async function connect(name: string, windows: string, canAnswer: boolean): Promise<boolean> {
  const page = globalThis as unknown as Record<string, (packed: Packed) => void>;
  /** Undefined if no engine has taken the port. */
  const once = async (): Promise<{ port: MessagePort; connection: string } | undefined> => {
    const connection = `${name}-${crypto.randomUUID()}`;
    const { promise: gone, resolve: leave } = Promise.withResolvers<void>();
    await new Promise<void>((resolve) => {
      // The engine takes this lock as a sign that the client is still there.
      void navigator.locks.request(`${connection}-client`, () => {
        resolve();
        return gone;
      });
    });
    const { port1: port, port2: other } = new MessageChannel();
    new SharedWorker(windows, { type: 'module', name: 'cauldron' }).port.postMessage({ type: 'connect', name: connection, canAnswer }, [other]);
    for (const end = Date.now() + 2000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 20))) {
      const { held = [] } = await navigator.locks.query();
      if (held.some((lock) => lock.name === `${connection}-engine`)) return { port, connection };
    }
    leave();
    return undefined;
  };
  const taken = await once();
  if (!taken) return false;
  const { port: engine, connection } = taken;
  void navigator.locks.request(`${connection}-engine`, () => (page as unknown as Record<string, () => void>)[`${name}Gone`]!());
  page[`${name}Send`] = ({ text, data }) => {
    engine.postMessage({ ...JSON.parse(text), ...(data !== undefined && { data: Uint8Array.fromBase64(data) }) });
  };
  engine.onmessage = ({ data: { data, ...message } }) => {
    page[`${name}Receive`]!({ text: JSON.stringify(message), ...(data && { data: data.toBase64() }) });
  };
  return true;
}
