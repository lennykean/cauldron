// Claude Code starts a container next to the project, runs something in it and stops it. Cauldron asks each time, until
// they say "Always". It begins as editing.ts.
import { sleep, until } from '../../editor/tests/harness.mjs';
import * as agents from './agents-panel.ts';
import { run, start, type Engine } from './containers.ts';
import { ask, CONTAINER, editing, isInPanel, toAgent } from './editing.ts';
import { since, withText, type Editor, type Step } from './story.ts';

const IMAGE = `library/cauldron-agent:${process.env.STORY_AGENT}`;
const HELPER = 'greeter-helper';
/** Belongs to no project. */
const OTHER = 'not-yours';

export const containers: Step[] = [
  ...editing.filter(({ name }) => ['project', 'start'].includes(name)),
  {
    name: 'make',
    title: 'It wants a container next to theirs, and Cauldron asks them',
    needs: ['start'],
    seconds: 180,
    async play({ editor, engine }) {
      await start(engine!, OTHER, { Image: IMAGE, Entrypoint: ['sleep', '1000'], Cmd: [] });
      await toAgent(editor!);
      await ask(editor!, `Please start a helper from ${IMAGE}`);
      const asked = performance.now();
      const question = await questionIn(editor!);
      const seen = `after ${since(asked)}: "${question}"`;
      if (!(await isInPanel(editor!))) throw new Error('The question has taken the keyboard');
      const row = await until('the row', async () => /Cauldron asks: Start a container/.test(await agents.row(editor!)) && agents.row(editor!), 10_000);
      if ((await namesIn(engine!)).includes(HELPER)) throw new Error('The container is there before anybody has said yes');
      return `${seen}. The row says "${row}"`;
    },
  },
  {
    name: 'allow',
    title: 'They click "Start"',
    needs: ['make'],
    seconds: 120,
    async play({ editor, engine }) {
      await press(editor!, 'Start');
      const allowed = performance.now();
      await until('the container', async () => (await namesIn(engine!)).includes(HELPER), 30_000);
      const seen = `the container is there after ${since(allowed)}`;
      await agents.screenWith(editor!, /The helper is there/, 60);
      await heard(engine!, 'I am ready');
      await heard(engine!, 'greeter-dev (you are in this one)');
      if (await heard(engine!, OTHER).then(() => true, () => false)) throw new Error(`It sees ${OTHER}`);
      return `${seen}, and the agent has read what it says. It does not see ${OTHER}`;
    },
  },
  {
    name: 'no',
    title: 'It wants to run a command there, and they say no',
    needs: ['allow'],
    seconds: 120,
    async play({ editor, engine }) {
      await toAgent(editor!);
      await ask(editor!, 'Please ask the helper `touch /tmp/was-here`');
      const question = await questionIn(editor!);
      await press(editor!, 'No');
      await agents.screenWith(editor!, /That was the helper/, 60);
      await heard(engine!, 'The person said no');
      if (!/missing/.test(await run(engine!, HELPER, 'ls /tmp/was-here 2>/dev/null || echo missing'))) throw new Error('It has run the command');
      return `"${question}". The command did not run, and the agent knows why`;
    },
  },
  {
    name: 'interrupt',
    title: 'It wants to run another one, and they interrupt it with Escape',
    needs: ['no'],
    seconds: 120,
    async play({ editor }) {
      await toAgent(editor!);
      await ask(editor!, 'Please ask the helper `hostname`');
      await questionIn(editor!);
      await editor!.press('Escape');
      const pressed = performance.now();
      await until('the question to go', async () => !(await dialog(editor!)), 20_000);
      return `The question is gone after ${since(pressed)}`;
    },
  },
  {
    name: 'always',
    title: 'It asks once more, and they say "Always"',
    needs: ['interrupt'],
    seconds: 120,
    async play({ editor, engine }) {
      await toAgent(editor!);
      await ask(editor!, 'Please ask the helper `echo from $(hostname)`');
      await questionIn(editor!);
      await press(editor!, 'Always in greeter');
      await until('the answer', async () => (await heard(engine!, 'Exit code 0').then(() => true, () => false)), 30_000);
      await agents.screenWith(editor!, /done|\u276f/, 30);
      return 'The agent has its output and "Exit code 0"';
    },
  },
  {
    name: 'stop',
    title: 'It stops the container, without a question',
    needs: ['always'],
    seconds: 120,
    async play({ editor, engine }) {
      await until('it to wait for a prompt', async () => (await agents.state(editor!)) === 'done', 60_000);
      await toAgent(editor!);
      await ask(editor!, 'Please stop the helper');
      const asked = performance.now();
      await until('it to stop', async () => !(await engine!.docker.containers.list()).some(({ Names }) => Names?.includes(`/${HELPER}`)), 60_000);
      if (await dialog(editor!)) throw new Error('It has asked again');
      return `stopped ${since(asked)} after the prompt`;
    },
  },
];

const namesIn = async ({ docker }: Engine): Promise<string[]> => (await docker.containers.list({ all: true })).flatMap(({ Names }) => Names ?? []).map((name) => name.slice(1));

const dialog = ({ page }: Editor): Promise<string> => page.evaluate(() => {
  const one = [...document.querySelectorAll('dialog, [role=dialog], [role=alertdialog]')].find((one) => one.checkVisibility());
  return one ? (one as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ') : '';
});

async function questionIn(editor: Editor): Promise<string> {
  await until('the question', async () => /asks/.test(await dialog(editor)), 60_000).catch(async (error: Error) => {
    throw new Error(`${error.message}\n${await agents.screen(editor)}`);
  });
  return dialog(editor);
}

async function press({ page }: Editor, name: string): Promise<void> {
  // A click that was meant for something else does not count.
  await sleep(700);
  const button = await until(`the button ${name}`, () => withText(page, 'button', name), 5000);
  await button.click();
}

/** The model has got this from a tool. */
async function heard(engine: Engine, text: string): Promise<void> {
  const { messages } = JSON.parse(await run(engine, CONTAINER, 'cat /tmp/request.json')) as { messages: unknown[] };
  if (!JSON.stringify(messages.at(-1)).includes(text) && !JSON.stringify(messages).includes(text)) throw new Error(`The model did not hear "${text}"`);
}
