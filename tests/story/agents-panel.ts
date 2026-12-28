// What somebody sees in the panel for agents.
import { until } from '../../editor/tests/harness.mjs';
import type { Editor } from './story.ts';

export const isOpen = ({ page }: Editor): Promise<boolean> => page.evaluate(() => !!document.querySelector('.cauldron-agents')?.checkVisibility());
/** Of the session in front. */
export const state = ({ page }: Editor): Promise<string> => page.$eval('.cauldron-agents .session.shown', (one) => (one as HTMLElement).dataset.state ?? '');
export const row = ({ page }: Editor): Promise<string> =>
  page.$eval('.cauldron-agents .session.shown', (one) => [...one.querySelectorAll('b, .text, .time')].map((part) => part.textContent).filter(Boolean).join(' | '));

export const screen = ({ page }: Editor): Promise<string> =>
  page.$$eval('.cauldron-agents .terminal-wrapper.active .xterm-rows > div', (rows) => rows.map((one) => one.textContent!.replaceAll('\u00a0', ' ').trimEnd()).join('\n').trimEnd());

/** Waits until the terminal in the panel shows this. */
export async function screenWith(editor: Editor, text: RegExp, seconds: number): Promise<void> {
  let last = '';
  await until(`${text} in the panel`, async () => text.test((last = await screen(editor))), seconds * 1000).catch((error: Error) => {
    throw new Error(`${error.message}\n${last}`);
  });
}
