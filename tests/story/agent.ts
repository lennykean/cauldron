// Claude Code works in the terminal of a container: it reads a file, asks before it changes it and before
// it runs a command, and says what it did. The model is the stand-in in tests/agents/model.ts, in the same
// container. This container has no network, so nothing can reach the real API.
//
// `tests/story/agent/registry.sh` makes the image and a registry with it, and says how to start this.
import { sleep, until } from '../../editor/tests/harness.mjs';
import { begin, engineOf, run, start } from './containers.ts';
import { note, since, type Step, type Story } from './story.ts';

const CONTAINER = 'agent';
const IMAGE = `library/cauldron-agent:${process.env.STORY_AGENT}`;

export const agent: Step[] = [
  {
    name: 'open',
    title: 'They open the page',
    seconds: 120,
    async play(story) {
      story.editor = await story.open();
      note(story, 'the editor can be used');
      story.engine = await engineOf(story.editor.page);
      return '';
    },
  },
  {
    name: 'container',
    title: 'They start a container that has Claude Code',
    needs: ['open'],
    seconds: 300,
    async play({ engine }) {
      await start(engine!, CONTAINER, { Image: IMAGE, HostConfig: { NetworkMode: 'none' } });
      const started = performance.now();
      const version = await run(engine!, CONTAINER, 'claude --version');
      const seen = `\`claude --version\` says ${version.trim()} after ${since(started)}`;
      const system = await run(engine!, CONTAINER, '. /etc/os-release; echo "$PRETTY_NAME"');
      return `${seen}, on ${system.trim()}`;
    },
  },
  {
    name: 'server',
    title: 'They start the dev server of the project',
    needs: ['container'],
    seconds: 60,
    async play({ engine }) {
      const started = performance.now();
      const vite = await begin(engine!, CONTAINER, 'exec node_modules/.bin/vite --port 5173');
      const ask = `node -e "fetch('http://localhost:5173/').then((answer) => answer.text()).then(console.log)"`;
      let answer = '';
      await until('the dev server', async () => /<h1>Hello/.test((answer = await run(engine!, CONTAINER, ask).catch(String))), 50_000).catch((error: Error) => {
        throw new Error(`${error.message}\nVite: ${vite.output}\n${answer}`);
      });
      return `Vite answers after ${since(started)}`;
    },
  },
  {
    name: 'claude',
    title: 'They start `claude` in a terminal',
    needs: ['server'],
    seconds: 180,
    async play(story) {
      const { editor, engine } = story;
      await editor!.command('cauldron.openTerminal', (await engine!.docker.containers.inspect(CONTAINER)).Id);
      // Without this, a check on the real server decides, which the stand-in does not have.
      await editor!.typeInTerminal('claude --permission-mode default\r');
      const started = performance.now();
      await screenWith(story, /^\s*❯/m, 150);
      return `It waits for a prompt after ${since(started)}`;
    },
  },
  {
    name: 'turn',
    title: 'Claude Code changes a file and runs it, and asks before',
    needs: ['claude'],
    seconds: 240,
    async play(story) {
      const { editor, engine } = story;
      const { page } = editor!;
      const started = performance.now();
      await page.keyboard.type('Please change the greeting');
      await screenWith(story, /Please change the greeting/, 20);
      await page.keyboard.press('Enter');
      const times: string[] = [];
      for (const [question, name] of [[/Do you want to make this edit/, 'the change'], [/Do you want to proceed/, 'the command']] as const) {
        await screenWith(story, question, 100);
        times.push(`it asked about ${name} after ${since(started)}`);
        // Keys that come right after a question are for what was there before.
        await sleep(500);
        await page.keyboard.press('Enter');
      }
      await screenWith(story, /I changed one line/, 100);
      times.push(`it was done after ${since(started)}`);
      const file = await run(engine!, CONTAINER, 'cat greeting.js');
      if (!file.includes("'Hello, Cauldron'")) throw new Error(`It has not changed the file:\n${file}`);
      return times.join(', ');
    },
  },
  {
    name: 'second',
    title: 'They start `claude` once more, in a second terminal',
    needs: ['turn'],
    seconds: 180,
    async play(story) {
      const { editor, engine } = story;
      await editor!.command('cauldron.openTerminal', (await engine!.docker.containers.inspect(CONTAINER)).Id);
      await until('a new terminal', async () => !/changed one line/.test(await editor!.terminal()));
      await editor!.typeInTerminal('claude --permission-mode default\r');
      const started = performance.now();
      await screenWith(story, /^\s*❯/m, 150);
      const seen = `The second one waits for a prompt after ${since(started)}`;
      const count = await run(engine!, CONTAINER, `grep -lx claude /proc/[0-9]*/comm | wc -l`);
      if (Number(count) !== 2) throw new Error(`${count.trim()} of them run, and not 2`);
      return seen;
    },
  },
];

/** Waits until the terminal shows this. */
async function screenWith({ editor }: Story, text: RegExp, seconds: number): Promise<void> {
  let screen = '';
  await until(`${text} in the terminal`, async () => text.test((screen = await editor!.terminal())), seconds * 1000).catch((error: Error) => {
    throw new Error(`${error.message}\n${screen}`);
  });
}
