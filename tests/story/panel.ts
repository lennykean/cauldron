// Somebody lets Claude Code work in a project, in its own panel: they choose it, answer its
// questions, close the panel while it works, and find it again. The model is the stand-in in tests/agents/model.ts,
// in the same container, as in agent.ts.
//
// The second project does not have Claude Code. The page downloads it, from a small npm on this PC.
import { readFileSync } from 'node:fs';
import type { ElementHandle } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { PROJECT_SHELL } from '../../extension/container-tools/terminals/addresses.ts';
import { sleep, until } from '../../editor/tests/harness.mjs';
import * as agents from './agents-panel.ts';
import { begin, engineOf, finished, run } from './containers.ts';
import { useOwnNpm } from './npm.ts';
import { note, since, type Editor, type Step, type Story } from './story.ts';

const PROJECT = 'greeter';
const CONTAINER = `${PROJECT}-dev`;
const IMAGE = `library/cauldron-agent:${process.env.STORY_AGENT}`;

/** The window of the project. The one from before stays, with the engine. */
let project: Editor;

export const panel: Step[] = [
  {
    name: 'project',
    title: 'They make a project from an image, and open it',
    seconds: 300,
    async play(story) {
      story.editor = await story.open();
      note(story, 'the editor can be used');
      story.engine = await engineOf(story.editor.page);
      await finished(story.engine.cauldron.environments.create({ from: { image: IMAGE }, name: PROJECT }) as never);
      note(story, 'the project is there');
      // The image can have an older one.
      const model = readFileSync(`${import.meta.dirname}/../agents/model.ts`);
      await story.engine.cauldron.files.write({ container: CONTAINER }, '/tmp/model.ts', model);
      await begin(story.engine, CONTAINER, 'exec node /tmp/model.ts --last /tmp/request.json');
      // It asks before it does something. Without this, a check on the real server decides, which the stand-in does not have.
      await run(story.engine, CONTAINER, `mkdir -p /root/.claude && echo '{"permissions":{"defaultMode":"default"}}' > /root/.claude/settings.json`);
      project = await story.editor.openWindow(`?project=${PROJECT}`);
      story.editor = project;
      const button = await until('the button of the agent', () => project.page.$('.agent-button'), 60_000);
      return `At the top right is "${await textOf(button)}"`;
    },
  },
  {
    name: 'start',
    title: 'They click on the agent',
    needs: ['project'],
    seconds: 180,
    async play({ start }) {
      const clicked = performance.now();
      await project.page.click('.agent-button');
      const choice = await project.page.waitForSelector('.cauldron-agents button.kind[data-kind=claude]', { visible: true });
      await choice!.click();
      // They are fast, and Claude Code is not there yet.
      await project.page.waitForSelector('.cauldron-agents');
      await project.page.waitForSelector('.cauldron-agents .terminal-wrapper.active', { timeout: 60_000 });
      const seen = [`its terminal is there after ${since(clicked)}`];
      await screenWith(/^\s*❯/m, 150);
      seen.push(`it waits for a prompt after ${since(clicked)}`);
      seen.push(`the row says "${await row()}"`);
      return seen.join(', ');
    },
  },
  {
    name: 'ask',
    title: 'It asks before it changes a file, and they close the panel',
    needs: ['start'],
    seconds: 240,
    async play() {
      const { page } = project;
      await page.keyboard.type('Please change the greeting');
      await screenWith(/Please change the greeting/, 20);
      await page.keyboard.press('Enter');
      const started = performance.now();
      await until('the row to say that it works', async () => /working/.test(await state()), 60_000);
      const works = await row();
      await page.click('.agent-button');
      await until('the panel to close', async () => !(await isOpen()));
      await until('the button to say that it asks', () => page.$('.agent-button .sign.asks'), 100_000);
      const asked = since(started);
      return `while it worked: "${works}". It asked after ${asked}, with the panel closed`;
    },
  },
  {
    name: 'answer',
    title: 'They open the panel again, and answer',
    needs: ['ask'],
    seconds: 240,
    async play({ engine }) {
      const { page } = project;
      const started = performance.now();
      await page.click('.agent-button');
      await screenWith(/Do you want to make this edit/, 20);
      const seen = [`the question is there after ${since(started)}: "${await row()}"`];
      await sleep(500);
      await page.keyboard.press('Enter');
      await screenWith(/Do you want to proceed/, 100);
      seen.push(`then "${await row()}"`);
      await sleep(500);
      await page.keyboard.press('Enter');
      await screenWith(/I changed one line/, 100);
      await until('the row to say that it is done', async () => /done/.test(await state()), 20_000);
      seen.push(`and at the end "${await row()}"`);
      const file = await run(engine!, CONTAINER, 'cat /work/greeting.js');
      if (!file.includes("'Hello, Cauldron'")) throw new Error(`It has not changed the file:\n${file}`);
      return seen.join(', ');
    },
  },
  {
    name: 'reload',
    title: 'They load the page of the project again',
    needs: ['answer'],
    seconds: 180,
    async play() {
      const { page } = project;
      await page.reload();
      await until('the button to say that it is there', () => page.$('.agent-button'), 60_000);
      await until('the panel', async () => (await isOpen()) || (await page.click('.agent-button'), false), 30_000);
      await screenWith(/I changed one line/, 30);
      return `The same session is there: "${await row()}"`;
    },
  },
  {
    name: 'first',
    title: 'They start it in a project that does not have it, and type at once',
    needs: ['reload'],
    seconds: 240,
    async play(story) {
      const engine = story.engine!;
      const { page } = project;
      // The other one needs memory, too.
      await page.hover('.cauldron-agents .session.shown');
      await page.click('.cauldron-agents .session.shown .end');
      const { Id } = await engine.docker.containers.inspect(CONTAINER);
      await until('only the project shell to remain', async () => {
        const [shell, ...others] = await engine.cauldron.terminals.list();
        return !others.length && shell?.container === Id && shell.state === 'running' && !!shell.labels[PROJECT_SHELL] && !shell.labels['cauldron.agent'];
      });
      await finished(engine.cauldron.environments.create({ from: { image: IMAGE }, name: 'fresh' }) as never);
      await begin(engine, 'fresh-dev', 'exec node /opt/model.ts');
      await run(engine, 'fresh-dev', 'rm -r /usr/local/bin/claude /root/.claude.json');
      const fresh = await project.openWindow('?project=fresh');
      const asked = await useOwnNpm(fresh.page);
      story.editor = project = fresh;
      await until('the button of the agent', () => fresh.page.$('.agent-button'), 60_000);
      const clicked = performance.now();
      await fresh.page.click('.agent-button');
      const choice = await fresh.page.waitForSelector('.cauldron-agents button.kind[data-kind=claude]', { visible: true });
      await choice!.click();
      await until('it to say what it does', () => fresh.page.$('.cauldron-agents .message.there'));
      await fresh.page.keyboard.type('Please change the greeting');
      await screenWith(/Choose the text style/, 100);
      const seen = [`its first screen is there after ${since(clicked)}, with ${asked.length} requests to npm`];
      const answer = async (question: RegExp, ...keys: string[]) => {
        await screenWith(question, 30);
        await sleep(500);
        for (const key of keys) await fresh.press(key);
      };
      await answer(/Choose the text style/, 'Enter');
      await answer(/Security notes/, 'Enter');
      await answer(/Trust this folder/, 'ArrowDown');
      await answer(/❯ Yes, I trust/, 'Enter');
      await screenWith(/❯\s*Please change the greeting/, 30);
      seen.push('and what they had typed is in the prompt');
      return seen.join(', ');
    },
  },
];

const textOf = (element: ElementHandle<Element>): Promise<string> => element.evaluate((one) => (one as HTMLElement).innerText.replaceAll('\n', ' ').trim());
const isOpen = () => agents.isOpen(project);
const state = () => agents.state(project);
const row = () => agents.row(project);
const screenWith = (text: RegExp, seconds: number) => agents.screenWith(project, text, seconds);
