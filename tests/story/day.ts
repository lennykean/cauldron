// A working day in one tab, from the address of a repository to an image in a registry.
//
// What Cauldron cannot do yet, the test does in another way, if there is one. So the steps after it can
// show what they need. The result says so: `workaround`.
import { join } from 'node:path';
import type { ElementHandle, Frame } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { sleep, until } from '../../editor/tests/harness.mjs';
import { tree } from '../src/paths.ts';
import { engineOf, run, start } from './containers.ts';
import { GIT_HOST, serveRepository } from './repository.ts';
import { appAt, note, NotThereYet, projectIn, since, withText, type Editor, type ProjectWindow, type Step, type Story } from './story.ts';

const PROJECT = 'shop';
const FOLDER = `/workspaces/${PROJECT}`;
/** The container in which they work. */
const DEV = 'shop-dev';
/** The front end while they work on it, and the app as its users get it. */
const PORT = { work: 5173, app: 8080 };
const TITLE = 'Groceries';
/** On the Git server, which is on this PC. */
const PERSON = { name: 'ada', password: 'analytical-engine' };

export const day: Step[] = [
  {
    name: 'open',
    title: 'They open the page, and can say what they want to work on',
    seconds: 120,
    async play(story) {
      story.repository = await serveRepository(join(tree, 'templates/web-app'), PROJECT, PERSON);
      story.editor = await story.open();
      note(story, 'the editor can be used');
      story.engine = await engineOf(story.editor.page);
      const field = await until('the field', () => projectField(story.editor!), 5000).catch(() => undefined);
      if (!field) story.detours.push('The first page does not ask for a project yet');
      return '';
    },
  },
  {
    name: 'create',
    title: 'They paste the address of a repository, and are in the project',
    needs: ['open'],
    seconds: 600,
    async play(story) {
      const { editor, person } = story;
      const field = await until('the field', () => projectField(editor!), 5000).catch(() => {
        throw new NotThereYet('The first page does not ask for a project');
      });
      await person!.click(field!);
      await person!.type(`https://${GIT_HOST}/acme/${PROJECT}`);
      await editor!.press('Enter');
      const started = performance.now();
      story.shop = await projectInFront(editor!);
      await until('the files', async () => (await story.shop!.text('.explorer-folders-view .monaco-list-row')).includes('README.md'));
      const files = since(started);
      note(story, 'the files of the project are there');
      await until('a prompt', async () => /[#$] *$/m.test(await story.shop!.terminal()), 200_000);
      const prompt = since(started);
      note(story, 'the terminal can be used');
      await until('the front end', async () => (await fetch(`http://127.0.0.1:${PORT.work}/`, { signal: AbortSignal.timeout(3000) })).ok, 400_000);
      await showApp(story.shop, PORT.work);
      const app = await appAt(editor!, PORT.work, 'h1', 60_000);
      // Then the API behind it has answered, too.
      await until('the API', () => app.$eval('main', (main) => /\d+ open/.test(main.textContent ?? '')), 60_000);
      note(story, 'the app is there');
      await openFile(story, 'web/src/App.tsx');
      return `The files were there ${files} after Enter, a prompt after ${prompt}, and the app after ${since(started)}`;
    },
  },
  {
    name: 'change',
    title: 'They change the front end, and see it as soon as they save',
    needs: ['create'],
    seconds: 120,
    async play({ editor, person, shop }) {
      const app = await appAt(editor!, PORT.work, 'h1');
      await app.evaluate(() => void (document.body.dataset.sameAsBefore = 'yes'));
      await changeTitle(editor!, shop!, person!, TITLE);
      const typed = performance.now();
      await editor!.save();
      await until('the new title', async () => (await titleOf(app)) === TITLE, 60_000);
      const seen = since(typed);
      if (!(await app.evaluate(() => document.body.dataset.sameAsBefore))) throw new Error(`The app has loaded again to show the change, after ${seen}`);
      const saved = await addTask(app, 'Milk');
      return `The new title was there ${seen} after they had saved, without loading the app again. A new task was in the database after ${saved}`;
    },
  },
  {
    name: 'debug',
    title: 'A click in the app stops at a breakpoint in the API',
    needs: ['create'],
    seconds: 120,
    async play(story) {
      const { person } = story;
      const page = story.shop!.view;
      await openFile(story, 'api/src/tasks.ts');
      await until('a click next to the line that saves a task', async () => {
        const line = await withText(page, '.view-line', 'insert into tasks');
        return line && person!.click(await numberOf(line), { at: 'before' });
      });
      const clicked = Date.now();
      await until('a breakpoint', () => page.$('.codicon-debug-breakpoint'), 5000);
      // The API runs since the project is open. Nobody starts it again or connects anything.
      // The page notes the time itself. On a busy computer, asking it from here can add a second or two.
      const shownAt = await page.evaluate(() => new Promise<number | null>((resolve) => {
        const begin = Date.now();
        const look = setInterval(() => {
          const isShown = [...document.querySelectorAll('.view-line span')].some((span) => getComputedStyle(span, '::after').content.includes('stops here in'));
          if (!isShown && Date.now() < begin + 30_000) return;
          clearInterval(look);
          resolve(isShown ? Date.now() : null);
        }, 30);
      }));
      if (shownAt === null) throw new Error('The line did not say within 30 s that the program stops there');
      const connected = `${((shownAt - clicked) / 1000).toFixed(1)} s`;
      const app = await appAt(story.editor!, PORT.work, 'h1');
      const added = performance.now();
      // It ends only after the program goes on.
      const saved = addTask(app, 'Bread');
      await until('the program to stop there', () => page.$('.codicon-debug-stackframe'), 30_000);
      const stopped = since(added);
      await until('its variables', async () => /title.*Bread/.test(await page.$eval('.debug-variables', (view) => view.textContent ?? '')), 10_000);
      const shown = since(added);
      await story.editor!.press('F5');
      await saved;
      return `The debugger was connected ${connected} after the click. The API stopped ${stopped} after a click in the app, and the variables were there after ${shown}`;
    },
  },
  {
    name: 'test',
    title: 'They run the tests in the terminal',
    needs: ['create'],
    seconds: 180,
    async play(story) {
      await openShell(story, 'npm');
      const { code, text, ms } = await inTerminal(story, 'npm test', 120);
      if (code) throw new Error(text);
      return `${/pass \d+/.exec(text)?.[0]} in ${(ms / 1000).toFixed(1)} s`;
    },
  },
  {
    name: 'run',
    title: 'They build the app, and run it as its users will get it',
    needs: ['change'],
    seconds: 600,
    async play(story) {
      const { editor, shop } = story;
      await openShell(story, 'docker');
      const { code, text, ms } = await inTerminal(story, 'docker compose up --build --detach web', 500);
      if (code) throw new Error(`It ended with ${code}:\n${text}`);
      await showApp(shop!, PORT.app);
      // Until the app answers, the preview has a page of its own there.
      const app = await until(`the app with the title ${TITLE}`, async () => {
        const app = await appAt(editor!, PORT.app, 'h1', 1000);
        return (await titleOf(app)) === TITLE && app;
      }, 60_000);
      const saved = await addTask(app, 'Eggs');
      return `It ran after ${(ms / 1000).toFixed(1)} s. A new task was in its database after ${saved}`;
    },
  },
  {
    name: 'commit',
    title: 'Source Control has their change, and they commit it',
    needs: ['change'],
    async play(story) {
      const { editor, person, shop } = story;
      const page = shop!.view;
      await shop!.command('workbench.view.scm');
      const changes = () => page.$$eval('.scm-view .resource .label-name', (all) => all.map((one) => one.textContent));
      const message = await until('the field for the message', () => page.$('.scm-view .scm-editor'), 5000).catch(() => {
        throw new NotThereYet('Source Control has no repository');
      });
      await until('their change', async () => (await changes()).join() === 'App.tsx', 15_000).catch(async () => {
        throw new Error(`The changes are ${(await changes()).join(', ') || 'not there'}`);
      });
      await person!.click(message!);
      await person!.type('Call it Groceries');
      const started = performance.now();
      await editor!.press(process.platform === 'darwin' ? 'Meta' : 'Control', 'Enter');
      // Nothing is staged, and VS Code asks once whether it should take everything.
      await person!.click(await until('the question', () => withText(page, '.monaco-dialog-box .monaco-button', 'Yes'), 10_000));
      // Git wants to know once who they are, as on every new computer.
      for (const [step, answer] of [['1/2', 'Ada'], ['2/2', 'ada@example.com']]) {
        await until(`the question ${step}`, async () => (await shop!.text('.quick-input-widget')).includes(step), 10_000);
        await person!.type(answer);
        await editor!.press('Enter');
      }
      await until('no more changes', async () => !(await changes()).length, 30_000);
      const done = since(started);
      // The image of this project has no Git, so this is Cauldron's own.
      await openShell(story, 'git');
      const { code, text } = await inTerminal(story, `git --no-pager log -1 --format='%an: %s'`, 30);
      if (code || !text.includes('Ada: Call it Groceries')) throw new Error(`git log ended with ${code}:\n${text}`);
      return `It took ${done}, with both answers about who they are. \`git log\` in the terminal shows it`;
    },
  },
  {
    name: 'push',
    title: 'They push it to a Git server, and log in',
    needs: ['commit'],
    seconds: 240,
    async play(story) {
      const { editor, person, shop } = story;
      void shop!.command('git.push').catch(() => {});
      const started = performance.now();
      await until('the question for the login', () => shop!.view.$('.cauldron-dialog input:enabled'), 20_000).catch(async () => {
        // Its message about that would be in the way of everything after this.
        const close = await withText(shop!.view, '.monaco-dialog-box .monaco-button', 'Cancel');
        if (close) await person!.click(close);
        throw new NotThereYet('Nobody asks for the login that the server wants');
      });
      for (const answer of [PERSON.name, PERSON.password]) {
        await person!.type(answer);
        if (answer !== PERSON.password) await editor!.press('Tab');
      }
      // For its first half second, a question takes no answer.
      await sleep(500);
      await editor!.press('Enter');
      await until('the commit on the server', () => story.repository!.log()[0] === 'Call it Groceries', 60_000);
      return `The commit was there ${since(started)} after they had asked for it`;
    },
  },
  {
    name: 'registry',
    title: 'They push the image to a registry in a container, and pull one from there',
    needs: ['run'],
    seconds: 240,
    async play(story) {
      await start(story.engine!, 'registry', { Image: 'registry:3', HostConfig: { PortBindings: { '5000/tcp': [{ HostPort: '5000' }] } } });
      await openShell(story, 'docker');
      const name = 'localhost:5000/shop/api:1.0';
      const { code, text, ms } = await inTerminal(story, `docker tag ${PROJECT}-api ${name} && docker push ${name}`, 200);
      if (code) throw new Error(text);
      const tags = await run(story.engine!, 'registry', 'wget -qO- http://localhost:5000/v2/shop/api/tags/list');
      if (!tags.includes('1.0')) throw new Error(`The registry has: ${tags}`);
      // An image that shares nothing with others, and that the cache of builds has forgotten, so that all of it has to come back.
      const lock = 'localhost:5000/shop/lock:1';
      const again = await inTerminal(story, `printf 'FROM scratch\\nCOPY package-lock.json /\\n' | docker build -q -t ${lock} -f - . && docker push -q ${lock} && docker rmi ${lock} && docker builder prune -af && docker pull ${lock}`, 100);
      if (again.code || !again.text.includes('Pull complete')) throw new Error(again.text);
      return `The push took ${(ms / 1000).toFixed(1)} s. Another image was built, pushed, removed and pulled in ${(again.ms / 1000).toFixed(1)} s`;
    },
  },
  {
    name: 'back',
    title: 'They close the page, come back, and go on',
    needs: ['change'],
    seconds: 300,
    async play(story) {
      const { editor } = story;
      const before = await story.shop!.tabs();
      const folder = await story.shop!.terminal();
      if (!folder) throw new Error('There was no terminal to come back to');
      // Without another tab, the browser would end.
      await editor!.browser.newPage();
      await editor!.page.close();
      await sleep(3000);
      const started = performance.now();
      story.editor = await editor!.openWindow();
      story.engine = await engineOf(story.editor.page);
      const row = await until('the project in the list', () => rowOf(story.editor!), 20_000);
      const opened = since(started);
      await story.person!.click(row!);
      story.shop = await projectInFront(story.editor);
      const shown = since(started);
      // The other app is in front of it.
      await story.person!.click(await until('the tab of the app', () => withText(story.shop!.view, '.tab .label-name', 'Tasks'), 20_000));
      const app = await appAt(story.editor, PORT.work, 'h1', 200_000);
      await until('their tasks', async () => (await app.$$eval('li', (all) => all.map((one) => one.textContent))).some((task) => task?.includes('Milk')), 60_000);
      const answered = since(started);
      const tabs = await story.shop.tabs();
      // The tab of an app can have its address as its name before, and its title now.
      if (tabs.length !== before.length) throw new Error(`There were ${before.join(', ')}, and now there are ${tabs.join(', ')}`);
      await until('a terminal', async () => /[#$] *$/m.test(await story.shop!.terminal()), 60_000);
      await openFile(story, 'web/src/App.tsx');
      await changeTitle(story.editor, story.shop, story.person!, 'Shopping');
      await story.editor.save();
      const saved = performance.now();
      await until('the next change', async () => (await titleOf(app)) === 'Shopping', 30_000);
      return `The list was there after ${opened}, the project after ${shown}, and the app with their tasks after ${answered}. The next change showed after ${since(saved)}`;
    },
  },
  {
    name: 'push again',
    title: 'They push once more, and nobody asks for the login',
    needs: ['push', 'back'],
    seconds: 120,
    async play(story) {
      await openShell(story, 'git');
      const { code, text, ms } = await inTerminal(story, `git commit -qam 'Call it Shopping' && git push`, 100);
      if (code) throw new Error(`It ended with ${code}:\n${text}`);
      if (story.repository!.log()[0] !== 'Call it Shopping') throw new Error('The server does not have the commit');
      if (await story.shop!.view.$('.cauldron-dialog')) throw new Error('There is a question');
      return `It took ${(ms / 1000).toFixed(1)} s`;
    },
  },
];

/** The field on the first page that takes a Git address, a folder, an image or a template. The cursor is in it. */
async function projectField({ page }: Editor): Promise<ElementHandle<Element> | undefined> {
  for (const frame of page.frames()) {
    const active = await frame.evaluateHandle(() => document.activeElement).catch(() => undefined);
    const field = active?.asElement() as ElementHandle<Element> | null | undefined;
    if (await field?.evaluate((field) => /git|template/i.test([field.getAttribute('aria-label'), field.getAttribute('placeholder')].join()))) return field!;
  }
  return undefined;
}

/** The project that opens in this tab, as soon as there is something to see. */
async function projectInFront({ page }: Editor): Promise<ProjectWindow> {
  const element = await until('the project', () => page.$('iframe.place.shown'), 300_000);
  return projectIn(await (element as ElementHandle<HTMLIFrameElement>).contentFrame());
}

/** The project in the list of Cauldron's page. */
async function rowOf({ page }: Editor): Promise<ElementHandle<Element> | undefined> {
  for (const frame of page.frames()) {
    const view = await frame.evaluate(() => document.body?.dataset.view).catch(() => undefined);
    if (view !== 'containers') continue;
    const name = await frame.evaluateHandle((name) => [...document.querySelectorAll('*')].find((one) => !one.children.length && one.textContent === name), PROJECT);
    return (name.asElement() as ElementHandle<Element> | null) ?? undefined;
  }
  return undefined;
}

/** The preview, beside the code. */
async function showApp(shop: ProjectWindow, port: number): Promise<void> {
  await shop.command('cauldron.show', { view: 'preview', params: { address: `http://localhost:${port}/` } }, { beside: true });
}

/** Opens a file of the project by its name, as with Cmd+P. */
async function openFile({ shop }: Story, path: string): Promise<void> {
  await shop!.command('workbench.action.focusFirstEditorGroup');
  await shop!.view.evaluate((path) => {
    const { commands, URI } = (globalThis as unknown as { editor: { commands: { executeCommand(name: string, uri: unknown): Promise<unknown> }; URI: { file(path: string): unknown } } }).editor;
    return commands.executeCommand('vscode.open', URI.file(path)).then(() => undefined);
  }, `${FOLDER}/${path}`);
}

/** A click on it selects the line, and one left of it makes a breakpoint. */
async function numberOf(line: ElementHandle<Element>): Promise<ElementHandle<Element>> {
  const number = await line.evaluateHandle((line) => {
    const { top } = line.getBoundingClientRect();
    const editor = line.closest('.monaco-editor')!;
    const row = [...editor.querySelectorAll('.margin-view-overlays > div')].find((row) => Math.abs(row.getBoundingClientRect().top - top) < 2);
    return row!.querySelector('.cgmr, .line-numbers')!;
  });
  return number as ElementHandle<Element>;
}

/** Types a new title into `web/src/App.tsx`, which is open. */
async function changeTitle(editor: Editor, shop: ProjectWindow, person: NonNullable<Story['person']>, title: string): Promise<void> {
  const isMac = process.platform === 'darwin';
  await until('a click on the title in the code', async () => {
    // The editor draws a line again when it knows its colors.
    const line = await withText(shop.view, '.view-line', '<h1>');
    if (!line) return false;
    await person.click(line, { at: 'left' });
    // A file that has just opened can put the cursor back into its first line.
    await sleep(300);
    return !(await shop.text('.statusbar')).includes('Ln 1,');
  }, 30_000);
  await editor.press('End');
  for (const _ of '</h1>') await editor.press('ArrowLeft');
  await editor.press(isMac ? 'Alt' : 'Control', 'Shift', 'ArrowLeft');
  await person.type(title);
}

const titleOf = (app: Frame): Promise<string | null> => app.$eval('h1', (title) => title.textContent);

/** Returns after how long it is in the list. It comes from the database. */
async function addTask(app: Frame, title: string): Promise<string> {
  await app.type('input[name="title"]', title);
  const started = performance.now();
  await app.click('form button');
  await until(`"${title}" in the list`, () => app.$$eval('li', (all, title) => all.some((one) => one.textContent?.includes(title)), title), 90_000);
  return since(started);
}

/** Every terminal is a shell in the project. It should have the tools of the project, `git` and `docker`. */
async function openShell(story: Story, tool: string): Promise<void> {
  const { shop } = story;
  await shop!.command('workbench.action.terminal.new');
  const { code, text } = await inTerminal(story, `pwd; command -v ${tool}`, 60);
  if (!text.split('\n').includes(FOLDER)) throw new Error(`The terminal is not in ${FOLDER}:\n${text}`);
  if (code) throw new NotThereYet(`The terminal has no \`${tool}\``);
}

let commands = 0;

/** Types a command, and waits until it has ended. */
async function inTerminal({ shop }: Story, command: string, seconds: number): Promise<{ code: number; text: string; ms: number }> {
  // The end of the command before is still there at first, so each has a number.
  const number = ++commands;
  await shop!.typeInTerminal(`clear; ${command}; echo "${number} ended with $?"\r`);
  const started = performance.now();
  const end = new RegExp(`^${number} ended with (\\d+)$`, 'm');
  const text = await until(`the end of "${command}"`, async () => {
    const text = await shop!.terminal();
    return end.test(text) ? text : undefined;
  }, seconds * 1000);
  return { code: Number(end.exec(text!)![1]), text: text!, ms: performance.now() - started };
}
