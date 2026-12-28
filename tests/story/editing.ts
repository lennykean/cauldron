// Claude Code and the editor know of each other: it sees what somebody has selected, and what it wants to change is
// shown in the editor. It begins as panel.ts.
import { sleep, until } from '../../editor/tests/harness.mjs';
import * as agents from './agents-panel.ts';
import { run, type Engine } from './containers.ts';
import { panel } from './panel.ts';
import { since, withText, type Editor, type Step } from './story.ts';

export const CONTAINER = 'greeter-dev';
export const FILE = '/work/greeting.js';

export const editing: Step[] = [
  ...panel.filter(({ name }) => name === 'project'),
  {
    name: 'start',
    title: 'They select a line, and start Claude Code then',
    needs: ['project'],
    seconds: 180,
    async play({ editor }) {
      await select(editor!, 'console.log(greeting);');
      await editor!.page.click('.agent-button');
      const clicked = performance.now();
      const choice = await editor!.page.waitForSelector('.cauldron-agents button.kind[data-kind=claude]', { visible: true });
      await choice!.click();
      await agents.screenWith(editor!, /manual mode on/, 100);
      const seen = `it waits for a prompt after ${since(clicked)}`;
      await declineAutoMode(editor!);
      await agents.screenWith(editor!, /1 line selected/, 20);
      return `${seen}, and knows what is selected`;
    },
  },
  {
    name: 'select',
    title: 'They select a line, and ask about "this line"',
    needs: ['start'],
    seconds: 120,
    async play({ editor, engine }) {
      await select(editor!, 'console.log(greeting);');
      await toAgent(editor!);
      const seen: string[] = [];
      await ask(editor!, 'What is up with this line?');
      await agents.screenWith(editor!, /Hello from the stand-in/, 60);
      seen.push(`The model gets "${await heard(engine!, 'console.log(greeting);')}"`);
      return seen.join(', ');
    },
  },
  {
    name: 'suggest',
    title: 'It wants to change the file, and the editor shows how',
    needs: ['select'],
    seconds: 180,
    async play(story) {
      const editor = story.editor!;
      await ask(editor, 'Please change the greeting');
      const asked = performance.now();
      await until('the comparison', async () => (await editor.tabs()).some((tab) => /suggested/.test(tab)), 60_000);
      const seen = [`the comparison is there after ${since(asked)}: "${(await editor.tabs()).join('", "')}"`];
      if (!(await isInPanel(editor))) throw new Error('The keyboard has left the panel');
      const before = await run(story.engine!, CONTAINER, `cat ${FILE}`);
      if (!before.includes("'Hello'")) throw new Error(`The file has changed without a question:\n${before}`);
      return seen.join(', ');
    },
  },
  {
    name: 'accept',
    title: 'They accept it in the editor',
    needs: ['suggest'],
    seconds: 120,
    async play(story) {
      const editor = story.editor!;
      const seen: string[] = [];
      await editor.page.click('.editor-actions .action-label[aria-label^="Accept This Change"]');
      const accepted = performance.now();
      await until('the comparison to close', async () => !(await editor.tabs()).some((tab) => /suggested/.test(tab)));
      await until('the file to change', async () => (await run(story.engine!, CONTAINER, `cat ${FILE}`)).includes("'Hello, Cauldron'"), 20_000);
      seen.push(`the file has changed ${since(accepted)} after the click`);
      await until('the new text in the editor', () => withText(editor.page, '.editor-container .view-line', 'Hello, Cauldron'), 10_000);
      seen.push('the editor shows it, in the tab from before');
      await agents.screenWith(editor, /Do you want to proceed/, 60);
      await sleep(500);
      await toAgent(editor);
      await editor.press('Enter');
      await agents.screenWith(editor, /I changed one line/, 60);
      return seen.join(', ');
    },
  },
  {
    name: 'again',
    title: 'They load the page again, and it still sees what they select',
    needs: ['accept'],
    seconds: 120,
    async play({ editor, engine }) {
      const { page } = editor!;
      await page.reload();
      await until('the button', () => page.$('.agent-button'), 60_000);
      await until('the panel', async () => (await agents.isOpen(editor!)) || (await page.click('.agent-button'), false), 30_000);
      await agents.screenWith(editor!, /I changed one line/, 30);
      const selected = performance.now();
      await select(editor!, "const greeting = 'Hello, Cauldron';");
      await toAgent(editor!);
      await agents.screenWith(editor!, /1 line selected/, 60);
      const seen = `Claude Code shows a selection after ${since(selected)}`;
      await ask(editor!, 'And what is up with this one?');
      const line = "const greeting = 'Hello, Cauldron';";
      return `${seen}, and the model gets "${await until('the model to hear of the new line', () => heard(engine!, line).catch(() => undefined), 30_000)}"`;
    },
  },
  {
    name: 'terminal',
    title: 'The next time, they answer in the terminal, while the editor shows it',
    needs: ['again'],
    seconds: 120,
    async play({ editor, engine }) {
      await suggestAgain(editor!, engine!);
      await agents.screenWith(editor!, /Do you want to make this edit/, 20);
      await sleep(500);
      await editor!.press('Enter');
      const answered = performance.now();
      await until('the comparison to close', async () => !(await isCompared(editor!)), 20_000);
      const closed = since(answered);
      await until('the file to change', async () => (await fileIn(engine!)).includes("'Hello, Cauldron'"), 20_000);
      await agents.screenWith(editor!, /Do you want to proceed/, 60);
      await sleep(500);
      await editor!.press('Enter');
      return `The comparison has closed by itself after ${closed}, and the file has changed`;
    },
  },
  {
    // The last one: after a rejection, the stand-in does not know where it is.
    name: 'reject',
    title: 'It wants to change it again, and they reject it in the editor',
    needs: ['terminal'],
    seconds: 120,
    async play({ editor, engine }) {
      await suggestAgain(editor!, engine!);
      await editor!.page.click('.editor-actions .action-label[aria-label^="Reject This Change"]');
      await until('the comparison to close', async () => !(await isCompared(editor!)));
      await until('Claude Code to stop asking', async () => !/Do you want to make this edit/.test(await agents.screen(editor!)), 10_000);
      await sleep(1000);
      if (!(await fileIn(engine!)).includes("'Hello'")) throw new Error('It has changed the file');
      return `The file is as before. The panel says "${await agents.row(editor!)}"`;
    },
  },
];

const fileIn = (engine: Engine): Promise<string> => run(engine, CONTAINER, `cat ${FILE}`);
const isCompared = async (editor: Editor): Promise<boolean> => (await editor.tabs()).some((tab) => /suggested/.test(tab));

/** The stand-in only knows one change. */
async function suggestAgain(editor: Editor, engine: Engine): Promise<void> {
  await run(engine, CONTAINER, `sed -i "s/Hello, Cauldron/Hello/" ${FILE}`);
  await until('it to wait for a prompt', async () => /done|new/.test(await agents.state(editor)), 60_000);
  await toAgent(editor);
  await ask(editor, 'Please change the greeting');
  await until('the comparison', () => isCompared(editor), 60_000);
  if (!(await isInPanel(editor))) throw new Error('The keyboard has left the panel');
}

export const isInPanel = ({ page }: Editor): Promise<boolean> => page.evaluate(() => !!document.activeElement?.closest('.cauldron-agents'));

/** What the model was told about the selection last. Fails if it was not this line. */
async function heard(engine: Engine, line: string): Promise<string> {
  const { messages } = JSON.parse(await run(engine, CONTAINER, 'cat /tmp/request.json')) as { messages: unknown[] };
  const told = JSON.stringify(messages).split('The user selected').slice(1).at(-1)?.split('This may or may not')[0] ?? '';
  const text = told.slice(0, told.indexOf(line) + line.length);
  if (!told.includes(line) || !told.includes(FILE)) throw new Error(`The model did not hear of it: "${told.slice(0, 300)}"`);
  return `The user selected${text.replaceAll('\\n', ' ')}`;
}

/** Selects a whole line of the file as people do. */
export async function select(editor: Editor, text: string): Promise<void> {
  const { page } = editor;
  await page.evaluate((path) => {
    const { commands, URI } = (globalThis as unknown as { editor: { commands: { executeCommand(...all: unknown[]): Promise<unknown> }; URI: { file(path: string): unknown } } }).editor;
    return commands.executeCommand('vscode.open', URI.file(path));
  }, FILE);
  // The editor draws its lines again while it opens the file.
  await until('a click on the line', async () => {
    const line = await withText(page, '.editor-container .view-line', text);
    return line?.click().then(() => true, () => false);
  });
  await editor.press('Home');
  await editor.press('Shift', 'End');
}

export const toAgent = ({ page }: Editor): Promise<void> => page.click('.cauldron-agents .terminal-wrapper.active');

/** Claude Code asks this a moment after its first start, if somebody has chosen to be asked. */
async function declineAutoMode(editor: Editor): Promise<void> {
  const isAsked = await agents.screenWith(editor, /Make auto mode your default/, 5).then(() => true, () => false);
  if (!isAsked) return;
  // It takes no keys in the first moment.
  await sleep(1000);
  await editor.press('Escape');
  await agents.screenWith(editor, /manual mode on/, 10);
}

export async function ask(editor: Editor, text: string): Promise<void> {
  await editor.page.keyboard.type(text);
  // A long line is on two.
  const words = (text: string) => text.replace(/\s+/g, '');
  await until(`"${text}" in the prompt`, async () => words(await agents.screen(editor)).includes(words(text)), 20_000);
  await editor.press('Enter');
}
