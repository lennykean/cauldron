// Starts a private headless Chrome with a temporary profile, and drives it over the
// DevTools protocol. It never touches a Chrome that is already running.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromePath } from '../../tools/chrome.ts';

export interface Page {
  /** Runs an expression in the page, and returns its value once it has one. */
  evaluate(expression: string): Promise<any>;
  /** Any command of the DevTools protocol. */
  send(method: string, params?: object): Promise<any>;
  close(): Promise<unknown>;
}

export interface PageOptions {
  onConsole?(type: string, text: string): void;
  /** Functions that the page can call, each with one text. */
  functions?: Record<string, (text: string) => void>;
  /**
   * Otherwise the page is like one in a private window, where Chrome keeps the files of the private
   * file system in memory. All pages with this share their files, and a process.
   */
  keepsFiles?: boolean;
}

export interface Chrome {
  version: string;
  pid: number | undefined;
  exitStatus(): { code: number | null; signal: NodeJS.Signals | null } | null;
  openPage(url: string, options?: PageOptions): Promise<Page>;
  close(): Promise<void>;
  /** As if the PC had run out of memory. */
  kill(): Promise<void>;
}

export interface ChromeOptions {
  flags?: string[];
  /** The folder of a profile, which stays. Otherwise there is a new one that is deleted in the end. */
  profile?: string;
}

const FLAGS = [
  '--headless=new',
  '--remote-debugging-port=0',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-extensions',
  '--disable-sync',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--mute-audio',
  // On a Mac, Chrome otherwise asks the user's keychain for a key for its cookies,
  // and sends no request until somebody answers.
  '--use-mock-keychain',
  '--password-store=basic',
];

export async function startChrome(program?: string, { flags = [], profile: ownProfile }: ChromeOptions = {}): Promise<Chrome> {
  program ??= await chromePath();
  const profile = ownProfile ?? mkdtempSync(join(tmpdir(), 'cauldron-chrome-'));
  const child = spawn(program, [...FLAGS, `--user-data-dir=${profile}`, ...flags, 'about:blank'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const kill = () => void child.kill('SIGKILL');
  process.once('exit', kill);
  let log = '';
  let ending = '';
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const exited = new Promise<void>((resolve) => child.once('exit', (code, signal) => {
    exitInfo = { code, signal };
    ending = `it ended with ${signal ?? code}`;
    resolve();
  }));
  /** Its connection can close a moment before it has ended. */
  const howItEnded = async () => {
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1000))]);
    return `${ending || 'it still runs'}\n${log.slice(-2000)}`;
  };

  const endpoint = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome did not start:\n${log}`)), 20_000);
    child.once('exit', (code) => reject(new Error(`Chrome exited with ${code}:\n${log}`)));
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      log += text;
      const address = log.match(/DevTools listening on (ws:\S+)/)?.[1];
      if (!address) return;
      clearTimeout(timer);
      resolve(address);
    });
  });
  const { send, onEvent, close: disconnect } = await connect(endpoint, howItEnded);

  async function openPage(url: string, { onConsole = () => {}, functions = {}, keepsFiles = false }: PageOptions = {}): Promise<Page> {
    // Pages of one site share a process, also with those that were closed. Its memories are only
    // free again when it ends. Pages with different profiles have a process each.
    const { browserContextId } = keepsFiles ? {} : await send('Target.createBrowserContext');
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method: string, params?: object) => send(method, params, sessionId);
    const loaded = Promise.withResolvers<void>();
    onEvent((event) => {
      if (event.sessionId !== sessionId) return;
      const { params } = event;
      if (event.method === 'Page.loadEventFired') loaded.resolve();
      if (event.method === 'Runtime.consoleAPICalled') {
        onConsole(params.type, params.args.map((arg: any) => arg.value ?? arg.description ?? '').join(' '));
      }
      if (event.method === 'Runtime.bindingCalled') functions[params.name]?.(params.payload);
      if (event.method === 'Runtime.exceptionThrown') {
        const { exception, text } = params.exceptionDetails;
        onConsole('exception', exception?.description ?? text);
      }
    });
    await page('Page.enable');
    await page('Runtime.enable');
    for (const name of Object.keys(functions)) await page('Runtime.addBinding', { name });
    await page('Page.navigate', { url });
    await loaded.promise;
    return {
      async evaluate(expression) {
        const { result, exceptionDetails: details } =
          await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (details) throw new Error(details.exception?.description ?? details.text);
        return result.value;
      },
      send: page,
      close: () => (keepsFiles ? send('Target.closeTarget', { targetId }) : send('Target.disposeBrowserContext', { browserContextId })),
    };
  }

  const { product } = await send('Browser.getVersion');
  const end = async () => {
    kill();
    await exited;
    disconnect();
    process.off('exit', kill);
    if (!ownProfile) rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  return {
    version: product,
    pid: child.pid,
    exitStatus: () => exitInfo,
    openPage,
    async close() {
      send('Browser.close').catch(() => {});
      await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
      await end();
    },
    kill: end,
  };
}

interface Event {
  method: string;
  params: any;
  sessionId?: string;
}

/** The connection to the browser: commands with answers, and events. */
async function connect(endpoint: string, howItEnded: () => Promise<string>) {
  const socket = new WebSocket(endpoint);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error('Cannot connect to Chrome'));
  });
  let next = 1;
  const waiting = new Map<number, { method: string } & PromiseWithResolvers<any>>();
  const listeners: ((event: Event) => void)[] = [];
  socket.onmessage = ({ data }) => {
    const { id, result, error, ...event } = JSON.parse(data as string);
    if (id === undefined) return listeners.forEach((listener) => listener(event));
    const command = waiting.get(id)!;
    waiting.delete(id);
    if (error) command.reject(new Error(`${command.method}: ${error.message}`));
    else command.resolve(result);
  };
  socket.onclose = async () => {
    const left = [...waiting.values()];
    waiting.clear();
    if (!left.length) return;
    const how = await howItEnded();
    for (const { method, reject } of left) reject(new Error(`${method}: Chrome is gone, ${how}`));
  };
  const send = (method: string, params: object = {}, sessionId?: string): Promise<any> => {
    const id = next++;
    const command = { method, ...Promise.withResolvers<any>() };
    waiting.set(id, command);
    socket.send(JSON.stringify({ id, method, params, sessionId }));
    return command.promise;
  };
  return { send, onEvent: (listener: (event: Event) => void) => void listeners.push(listener), close: () => socket.close() };
}
