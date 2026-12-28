// Shared test bench for Scry:
// - Unbuffered output and explicit per-step timeouts
// - Chrome for Testing 159 launcher with the built Scry MV3 extension & temporary profile inside scry/.work
// - Console log collector for verifying zero content logging

import { mkdtempSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import puppeteer, { type Browser, type Page, type WebWorker } from 'puppeteer-core';
import { buildExtension } from '../scripts/build.ts';
import { chromePath } from '../../tools/chrome.ts';
import { prepareProfile } from '../../tools/profile.ts';
import type { ScryEvent } from '../src/scry.ts';
import { chromeArguments, WORK_DIR, type LocalServers } from './local-sites.ts';
import { ScryRelay } from './relay.ts';

export function log(...parts: unknown[]): void {
  const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ') + '\n';
  writeSync(1, line);
}

/** The limits of the steps fit a quiet PC. A busy one takes a few times as long. */
export const SLACK = 5;

export async function withTimeout<T>(label: string, quietMs: number, fn: () => Promise<T>): Promise<T> {
  const ms = quietMs * SLACK;
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      fn(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`TIMEOUT after ${ms}ms in "${label}"`)), ms);
      }),
    ]);
    log(`[OK] ${label} (${Math.round(performance.now() - start)} ms)`);
    return result;
  } catch (err) {
    log(`[FAIL] ${label} (${Math.round(performance.now() - start)} ms): ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface ScrySession {
  browser: Browser;
  relay: ScryRelay;
  sw: WebWorker;
  offscreenPage: Page;
  worker: WebWorker;
  capturedLogs: string[];
  drainEvents: () => Promise<ScryEvent[]>;
  setPolicy: (policy: { allowAllLocal?: boolean; allowLocalHosts?: string[] }) => Promise<void>;
  close: () => Promise<void>;
}

export async function startChromeWithScry(servers: LocalServers): Promise<ScrySession> {
  const extDir = await buildExtension();
  const relay = await ScryRelay.start();
  const profile = mkdtempSync(join(WORK_DIR, 'profile-'));
  const capturedLogs: string[] = [];

  const browser = await puppeteer.launch({
    executablePath: await chromePath(),
    headless: true,
    pipe: true,
    userDataDir: await prepareProfile(profile),
    enableExtensions: [extDir],
    args: [...chromeArguments(servers), '--disable-background-networking', '--disable-component-update'],
  });

  try {
    const [extension] = [...(await browser.extensions()).values()];
    if (!extension) throw new Error('Scry extension did not load');

    let sw: WebWorker | undefined;
    for (let i = 0; i < 60 && !(sw = (await extension.workers())[0]); i++) await sleep(100);
    if (!sw) throw new Error('Scry service worker did not start');
    const swClient = await sw.client;
    swClient.on('Runtime.consoleAPICalled', (ev: { args?: Array<{ value?: unknown; description?: string }> }) => {
      capturedLogs.push(`[sw] ${(ev.args ?? []).map((a) => String(a.value ?? a.description ?? '')).join(' ')}`);
    });

    const offscreenTarget = await browser.waitForTarget((t) => t.url().endsWith('/offscreen.html'), { timeout: 10_000 });
    const offscreenPage = await offscreenTarget.asPage();
    offscreenPage.on('console', (msg) => capturedLogs.push(`[offscreen] ${msg.text()}`));

    let worker: WebWorker | undefined;
    for (let i = 0; i < 60 && !(worker = offscreenPage.workers()[0]); i++) await sleep(100);
    if (!worker) throw new Error('Scry dedicated worker did not start');
    const workerClient = await worker.client;
    workerClient.on('Runtime.consoleAPICalled', (ev: { args?: Array<{ value?: unknown; description?: string }> }) => {
      capturedLogs.push(`[worker] ${(ev.args ?? []).map((a) => String(a.value ?? a.description ?? '')).join(' ')}`);
    });

    // `worker.evaluate` waits for ever if Puppeteer attached after the worker had started, which
    // happens often on macOS. Chrome itself does not mind.
    const call = async (expression: string): Promise<unknown> => {
      const { result, exceptionDetails } = await workerClient.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    };

    // Wait for worker globals to initialize.
    for (let i = 0; i < 50 && !(await call('globalThis.scryReady === true')); i++) await sleep(100);

    await call(`scryConnectRelay(${JSON.stringify(relay.wsUrl)})`);
    await relay.waitForWorker(10_000);

    return {
      browser,
      relay,
      sw,
      offscreenPage,
      worker,
      capturedLogs,
      drainEvents: () => call('scryDrainEvents()') as Promise<ScryEvent[]>,
      setPolicy: (policy) => call(`scrySetPolicy(${JSON.stringify(policy)})`) as Promise<void>,
      async close() {
        await relay.close().catch(() => {});
        await browser.close().catch(() => {});
        rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      },
    };
  } catch (err) {
    await relay.close().catch(() => {});
    await browser.close().catch(() => {});
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    throw err;
  }
}
