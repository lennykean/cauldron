// Starts everything that the browser tests need, and finds things in the panel the way a
// screen reader does: by their role and name.

import assert from 'node:assert/strict';
import type { ElementHandle, Page } from 'puppeteer-core';
import { DockerConnection, startProxy, type Proxy } from '@cauldron/dev-proxy';
import { cleanUp, collect, docker, eventually, PATIENCE, prefix, pullTestImage, text } from '@cauldron/test-support';
import { openExtension, type TestBrowser } from '@cauldron/test-support/browser';
import { startDockerHub, type DockerHub } from '@cauldron/test-support/docker-hub';
import { Relay } from '@cauldron/test-support/relay';
import { chromeArguments, type LocalServers } from '../../../scry/test/local-sites.ts';

/** Prints a number ten times a second, and stops at once when asked to. */
export const COUNT = 'trap "exit 0" TERM; i=0; while true; do i=$((i+1)); echo "line $i"; sleep 0.1; done';

export const relay = new Relay();
export const viaRelay = new DockerConnection(relay.host);
export let proxy: Proxy;
export let session: TestBrowser;
export let panel: Page;
let hub: DockerHub | undefined;

/** With a real Docker. At first, the panel has an old address of the proxy: see `connect`. */
export async function setUp(): Promise<void> {
  await pullTestImage();
  await relay.start();
  await restartProxy();
  session = await openExtension({ proxy: `${proxy.address}/#old` });
  panel = session.panel;
}

/** As people use it. Chrome also finds the sites, if there are any. */
export async function openWithEngine(sites?: LocalServers): Promise<void> {
  hub = await startDockerHub();
  session = await openExtension({ args: chromeArguments(sites, hub.sites) });
  panel = session.panel;
}

export async function closeWithEngine(): Promise<void> {
  await session?.close();
  await hub?.close();
}

export async function reopenPanel(): Promise<void> {
  panel = await session.openPanel();
}

export async function tearDown(): Promise<void> {
  await session?.close();
  await proxy?.close();
  await relay.stop();
  await cleanUp();
}

/** The new proxy listens at the same address, but has another token. */
export async function restartProxy(): Promise<void> {
  proxy = await startProxy({ docker: viaRelay, port: proxy && Number(new URL(proxy.address).port) });
}

export async function connect(): Promise<void> {
  await type('Proxy address', `${proxy.address}/#${proxy.token}`);
  await click('Connect');
  await find('button', 'Run');
}

export async function find(role: string, name: string): Promise<ElementHandle<HTMLElement>> {
  return (await panel.waitForSelector(`::-p-aria([name="${name}"][role="${role}"])`, { timeout: PATIENCE })) as ElementHandle<HTMLElement>;
}

export async function click(name: string): Promise<void> {
  await (await find('button', name)).click();
}

/** Replaces what is in the field. */
export async function type(field: string, text: string): Promise<void> {
  const element = await find('textbox', field);
  await element.click({ count: 3 });
  await panel.keyboard.press('Delete');
  await element.type(text);
}

export function alerts(): Promise<string> {
  return panel.$$eval('[role=alert]', (alerts) => alerts.map((alert) => (alert as HTMLElement).innerText.replaceAll(/\s+/g, ' ')).join(' '));
}

export function alertWith(text: string): Promise<boolean> {
  return eventually(`the message "${text}"`, async () => (await alerts()).includes(text));
}

export function logs(): Promise<string[]> {
  return panel.$eval('[role=log]', (log) => (log as HTMLElement).innerText.split('\n').filter(Boolean));
}

/** What the panel shows about a container, or undefined if it does not show it. */
export function row(name: string): Promise<{ Image: string; State: string; Ports?: string } | undefined> {
  return panel.$$eval(
    'li',
    (rows, name) => {
      const row = rows.find((row) => row.querySelector('h3')!.textContent === name);
      if (!row) return undefined;
      const details = [...row.querySelectorAll('dt')].map((term) => [term.textContent, (term.nextElementSibling as HTMLElement).innerText]);
      return Object.fromEntries(details);
    },
    prefix + name,
  );
}

// Docker can report running before the shell has installed its TERM handler.
export async function readyToStop(id: string): Promise<void> {
  await eventually(`line 1 from ${id} after setting its TERM handler`, async () => text(await collect(await docker.containers.logs(id))).split('\n').includes('line 1'));
}

/** The test programs catch TERM and exit successfully. Only Cauldron also says who stopped them. */
export async function stoppedState(id: string): Promise<RegExp> {
  const state = await eventually(`${id} to exit`, async () => {
    const { State } = await docker.containers.inspect(id);
    return State.Status === 'exited' && State;
  });
  assert.equal(state.Running, false);
  assert.equal(state.ExitCode, 0);
  const { OperatingSystem } = await docker.info();
  assert.ok(OperatingSystem, 'expected the engine to identify itself');
  const cauldron = OperatingSystem === 'Cauldron';
  assert.equal(state.EndedBy, cauldron ? 'user' : undefined);
  return cauldron ? /^stopped$/ : /^exited \(0\)$/;
}

export function rowWith(name: string, state: RegExp) {
  return eventually(`${name} to be ${state}`, async () => {
    const shown = await row(name);
    return shown && state.test(shown.State) ? shown : undefined;
  });
}

export function rowGone(name: string): Promise<boolean> {
  return eventually(`${name} to disappear`, async () => !(await row(name)));
}

/** Docker calls a container "running" shortly before its ports are open. */
export function openPortsOf(name: string): Promise<string> {
  return eventually(`the open ports of ${name}`, async () => {
    const ports = (await row(name))?.Ports;
    return ports?.includes('->') ? ports : undefined;
  });
}
