// Claude Code looks at the editor and points at lines, and they walk through its marks and clear them. It begins as
// editing.ts.
import { sleep, until } from '../../editor/tests/harness.mjs';
import * as agents from './agents-panel.ts';
import { run } from './containers.ts';
import { ask, CONTAINER, editing, FILE, isInPanel, select, toAgent } from './editing.ts';
import { since, withText, type Editor, type Step } from './story.ts';
import { MAIN_KEY } from './views.ts';

export const marks: Step[] = [
  ...editing.filter(({ name }) => ['project', 'start'].includes(name)),
  {
    name: 'point',
    title: 'It looks at the editor, and points at two lines',
    needs: ['start'],
    seconds: 180,
    async play({ editor, engine }) {
      await select(editor!, 'console.log(greeting);');
      await toAgent(editor!);
      await ask(editor!, 'Please point at what matters here');
      const asked = performance.now();
      await until('two numbers', async () => (await shown(editor!)).length === 2, 60_000).catch(async (error: Error) => {
        throw new Error(`${error.message}\n${await agents.screen(editor!)}`);
      });
      const seen = `after ${since(asked)}: ${(await shown(editor!)).join(', ')}`;
      await agents.screenWith(editor!, /mark 2 is where/, 30);
      if (/Do you want to/.test(await agents.screen(editor!))) throw new Error('It has asked for permission');
      if (!(await isInPanel(editor!))) throw new Error('The keyboard has left the panel');
      const told = await run(engine!, CONTAINER, 'cat /tmp/request.json');
      for (const text of [`${FILE} is in front`, 'Selected, from line 2 to line 2', `1. ${FILE}:2`]) if (!told.includes(text)) throw new Error(`The model did not hear "${text}"`);
      return `${seen}. It knew the file in front and the selected line`;
    },
  },
  {
    name: 'walk',
    title: 'They walk through the marks, while the keyboard stays with the agent',
    needs: ['point'],
    seconds: 60,
    async play({ editor }) {
      const lines: string[] = [];
      for (const [key, line] of [['.', 2], ['.', 1], ['.', 2], [',', 1]] as const) {
        await editor!.press('Control', 'Meta', key);
        await until(`line ${line}`, async () => (await place(editor!)).startsWith(`Ln ${line},`), 5000);
        lines.push(String(line));
      }
      const said = await editor!.page.$eval('.cauldron-mark > .place', (one) => one.textContent);
      if (said !== '2 of 2') throw new Error(`In the box is "${said}"`);
      await editor!.page.click('.cauldron-mark > button[aria-label="Previous Mark"]');
      await until('line 2 after a click on the arrow', async () => (await place(editor!)).startsWith('Ln 2,'), 5000);
      if (!(await isInPanel(editor!))) throw new Error('The keyboard has left the panel');
      return `The keys lead to the lines ${lines.join(', ')}, and an arrow in the box back to 2`;
    },
  },
  {
    name: 'reload',
    title: 'They load the page again, and the marks are still there',
    needs: ['walk'],
    seconds: 120,
    async play({ editor }) {
      const { page } = editor!;
      const before = (await shown(editor!)).join(', ');
      await page.reload();
      await until('the numbers', async () => (await shown(editor!)).join(', ') === before, 60_000);
      return before;
    },
  },
  {
    name: 'change',
    title: 'They change the code: a mark moves with its line, and goes when the line changes',
    needs: ['reload'],
    seconds: 60,
    async play({ editor }) {
      await select(editor!, 'const greeting');
      await editor!.press('Home');
      await editor!.press('Enter');
      await until('both to move', async () => (await shown(editor!)).join() === '1 at line 3,2 at line 2', 5000);
      const moved = (await shown(editor!)).join(', ');
      await editor!.page.keyboard.type('// ');
      await until('the second one to go', async () => (await shown(editor!)).join() === '1 at line 3', 5000);
      return `First ${moved}, then ${(await shown(editor!)).join(', ')}`;
    },
  },
  {
    name: 'list',
    title: 'They look at the list',
    needs: ['change'],
    seconds: 60,
    async play({ editor }) {
      const { page } = editor!;
      const tab = await until('the tab', () => withText(page, '.part.panel .composite-bar .action-item', 'Marks'), 5000);
      await tab.click();
      const rows = await until('the list', async () => ((await list(editor!)).length === 2 ? list(editor!) : undefined), 5000);
      return `It has "${rows.join('", "')}"`;
    },
  },
  {
    name: 'clear',
    title: 'They clear it there',
    needs: ['list'],
    seconds: 60,
    async play({ editor }) {
      const { page } = editor!;
      await page.hover('.part.panel .monaco-list-row:nth-child(2)');
      await page.click('.part.panel .monaco-list-row:nth-child(2) .action-label[aria-label^="Clear"]');
      await until('the tab to go', async () => !(await withText(page, '.part.panel .composite-bar .action-item', 'Marks')), 5000);
      if ((await shown(editor!)).length) throw new Error('The number is still in the code');
      return 'The number and the tab are gone';
    },
  },
  {
    name: 'end',
    title: 'It points again, and they end it: its marks go, too',
    needs: ['clear'],
    seconds: 120,
    async play({ editor }) {
      const { page } = editor!;
      await editor!.press(MAIN_KEY, 's');
      await until('the panel', async () => (await agents.isOpen(editor!)) || (await page.click('.agent-button'), false), 30_000);
      await toAgent(editor!);
      await ask(editor!, 'Please point at it again');
      await until('its numbers', async () => (await shown(editor!)).length > 0, 60_000);
      await until('it to be done', async () => (await agents.state(editor!)) === 'done', 30_000);
      const seen = (await shown(editor!)).join(', ');
      for (let i = 0; i < 2; i++) await editor!.press('Control', 'd');
      await until('the marks to go', async () => (await shown(editor!)).length === 0, 20_000);
      return `First ${seen}, then none`;
    },
  },
  {
    name: 'typed',
    title: 'They type `claude` in a normal terminal, and it points there, too',
    needs: ['end'],
    seconds: 240,
    async play({ editor, engine }) {
      const { page } = editor!;
      const shell = () => page.$$eval('.part.panel .terminal-wrapper.active .xterm-rows > div', (rows) => rows.map((one) => one.textContent!.replaceAll('\u00a0', ' ').trimEnd()).join('\n').trimEnd());
      const shellWith = async (text: RegExp, seconds: number) => {
        await until(`${text} in the terminal`, async () => text.test(await shell()), seconds * 1000).catch(async (error: Error) => {
          throw new Error(`${error.message}\n${await shell()}`);
        });
      };
      await editor!.command('workbench.action.closeAuxiliaryBar');
      await editor!.command('workbench.action.terminal.new');
      await shellWith(/[#$]$/, 60);
      // Its own commands still work, although there are more arguments in front of them.
      await page.keyboard.type('clear; claude --version; claude mcp list; echo "ended with $?"\r');
      await shellWith(/ended with 0/, 150);
      const own = (await shell()).split('\n').slice(0, -1).join(' | ');
      await page.keyboard.type('clear; claude\r');
      await shellWith(/^\s*❯/m, 150);
      // It gets the tools of its servers up to half a second after that, and nobody types a prompt as fast as this.
      await sleep(1000);
      await page.keyboard.type('Please point at what matters here');
      await shellWith(/what matters here/, 20);
      await editor!.press('Enter');
      await until('its numbers', async () => (await shown(editor!)).length > 0, 90_000).catch(async (error: Error) => {
        const tools = await run(engine!, CONTAINER, `node -e "const r=JSON.parse(require('fs').readFileSync('/tmp/request.json'));console.log((r.tools||[]).map(t=>t.name).join(' '))"; tr '\\\\0' '\\\\n' < /proc/$(pidof claude | cut -d' ' -f1)/cmdline`).catch(String);
        throw new Error(`${error.message}\n${await shell()}\n${tools}`);
      });
      const seen = (await shown(editor!)).join(', ');
      await shellWith(/mark 2 is where/, 30);
      if (/Do you want to/.test(await shell())) throw new Error('It has asked for permission');
      return `${seen}. Before that: ${own}`;
    },
  },
];

/** The numbers at the left of the lines, in the order of the numbers: `1 at line 2`. */
async function shown({ page }: Editor): Promise<string[]> {
  return page.evaluate(() => {
    const lines = [...document.querySelectorAll<HTMLElement>('.editor-container .margin-view-overlays > div')].map((one) => ({ top: one.getBoundingClientRect().top, number: one.querySelector('.line-numbers')?.textContent }));
    const found = [...document.querySelectorAll<HTMLElement>('.editor-container .glyph-margin-widgets > *')].flatMap((one) => {
      const picture = /url\("data:image\/svg\+xml;base64,([^"]+)"\)/.exec(getComputedStyle(one).backgroundImage + getComputedStyle(one, '::before').backgroundImage)?.[1];
      const number = picture && />(\d+)<\/text>/.exec(atob(picture))?.[1];
      const { top } = one.getBoundingClientRect();
      const line = lines.find((other) => Math.abs(other.top - top) < 3)?.number;
      return number ? [`${number} at line ${line}`] : [];
    });
    return found.sort();
  });
}

/** `Ln 2, Col 1` */
const place = ({ page }: Editor): Promise<string> => page.$eval('#status\\.editor\\.selection', (one) => one.textContent ?? '');

const list = ({ page }: Editor): Promise<string[]> => page.$$eval('.part.panel .monaco-list-row', (rows) => rows.map((one) => one.textContent!.trim()));
