// What a story consists of, and what the steps of all stories need.
import type { Browser, ElementHandle, Frame, Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { sleep, until } from '../../editor/tests/harness.mjs';
import type { Engine } from './containers.ts';
import type { Person } from './person.ts';
import type { Repository } from './repository.ts';

/** What a story needs of editor/tests/harness.mjs. */
export interface Editor {
  browser: Browser;
  page: Page;
  /** The addresses that the page has asked for. */
  requests: string[];
  log: string[];
  /** Runs a command of VS Code. */
  command(name: string, ...args: unknown[]): Promise<unknown>;
  /** The content of a view of the container tools. */
  webview(view: string, ms?: number): Promise<Frame>;
  tabs(): Promise<string[]>;
  press(...keys: string[]): Promise<void>;
  save(): Promise<void>;
  terminal(): Promise<string>;
  typeInTerminal(text: string): Promise<void>;
  screenshot(file: string): Promise<unknown>;
  reload(): Promise<void>;
  /** Another tab of the same browser, with this address, or with the same one. */
  openWindow(address?: string): Promise<Editor>;
  close(): Promise<void>;
}

/** What all steps share. */
export interface Story {
  /** When it began, as in `performance.now()`. */
  start: number;
  /** What was done in another way than the story tells, and why. */
  detours: string[];
  /** Moments that people notice, in milliseconds since the start. */
  times: Record<string, number>;
  open(options?: { bridge?: boolean }): Promise<Editor>;
  editor?: Editor;
  /** The project that they work on. It is in the same tab. */
  shop?: ProjectWindow;
  /** Who uses it. */
  person?: Person;
  /** On this PC. */
  repository?: Repository;
  /** The engine of the page, for what nobody can see, and for what is still missing. */
  engine?: Engine;
}

/** VS Code with a project. Its page is a frame of the tab, or the tab itself after a reload. */
export interface ProjectWindow {
  view: Frame;
  command(name: string, ...args: unknown[]): Promise<unknown>;
  text(selector: string): Promise<string>;
  tabs(): Promise<string[]>;
  terminal(): Promise<string>;
  /** Waits for a prompt before. That of a shell, if there is no other one. */
  typeInTerminal(text: string, prompt?: RegExp): Promise<void>;
}

/** What people see in this tab: a project is in a frame, and Cauldron itself is the page. */
export async function inFront(page: Page): Promise<ProjectWindow> {
  if (!new URL(page.url()).searchParams.has('project')) return projectIn(page.mainFrame());
  const frame = await until('the project', async () => (await page.$('iframe.place.shown'))?.contentFrame(), 60_000);
  return projectIn(frame as Frame);
}

export function projectIn(view: Frame): ProjectWindow {
  const text = (selector: string) => view.$$eval(selector, (all) => all.map((one) => (one.textContent ?? '').replaceAll('\u00a0', ' ').trimEnd()).join('\n').trimEnd());
  const terminal = () => text('.terminal-wrapper.active .xterm-rows > div');
  return {
    view,
    text,
    terminal,
    command: (name, ...args) => view.evaluate((name, args) => (globalThis as unknown as { editor: { commands: { executeCommand(name: string, ...args: unknown[]): Promise<unknown> } } }).editor.commands.executeCommand(name, ...args), name, args),
    tabs: async () => (await text('.tabs-container .tab .label-name')).split('\n'),
    async typeInTerminal(typed, prompt = /[#$] *$/m) {
      await until('the terminal', async () => {
        await view.click('.terminal-wrapper.active');
        return view.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea'));
      });
      await until('the prompt', async () => prompt.test(await terminal()), 60_000);
      await sleep(250);
      await view.page().keyboard.type(typed);
    },
  };
}

export interface Step {
  name: string;
  title: string;
  /** The steps that this one goes on from. */
  needs?: string[];
  /** May report NotThereYet when exploring an unfinished feature. */
  optional?: boolean;
  /** The time limit. */
  seconds?: number;
  /** Returns what it has seen. */
  play(story: Story): Promise<string>;
}

/** A missing feature fails the story unless the step is optional. */
export class NotThereYet extends Error {}

export const since = (start: number): string => `${((performance.now() - start) / 1000).toFixed(1)} s`;

export function note({ start, times }: Pick<Story, 'start' | 'times'>, what: string): void {
  times[what] ??= Math.round(performance.now() - start);
}

export const textOf = (view: Frame): Promise<string> => until('the view to show something', () => view.evaluate(() => document.body.innerText.trim()));

/** The first element with this text in it. */
export async function withText(page: Page | Frame, selector: string, text: string): Promise<ElementHandle<Element> | undefined> {
  for (const element of await page.$$(selector)) {
    // The editor shows spaces as characters that do not break lines.
    if (await element.evaluate((one, wanted) => one.textContent?.replaceAll('\u00a0', ' ').includes(wanted), text)) return element;
  }
  return undefined;
}

/** The page of an app at this port, as soon as it has such an element. It is in a frame of the preview. */
export function appAt({ page }: Editor, port: number, selector: string, ms = 10_000): Promise<Frame> {
  return until(`the app on port ${port}`, async () => {
    for (const frame of page.frames()) {
      if (frame.url().startsWith(`http://${port}.`) && (await frame.$(selector))) return frame;
    }
    return undefined;
  }, ms);
}
