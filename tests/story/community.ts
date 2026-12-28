// Open the upstream folder as a project. The editor, shell and Rewind all use the browser's copy.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { until } from '../../editor/tests/harness.mjs';
import { CAULDRON_PATH, messageIn } from '../../extension/api-client/src/index.ts';
import { tree } from '../src/paths.ts';
import { engineOf, run, type Engine } from './containers.ts';
import { listOn } from './list.ts';
import { appAt, inFront, note, since, withText, type ProjectWindow, type Step } from './story.ts';

const PROJECT = 'gitea-postgres';
const SOURCE = join(tree, 'examples', PROJECT);
const DEV = `${PROJECT}-dev`;
const WEB = `${PROJECT}-gitea-1`;
const DB = `${PROJECT}-db-1`;
const PORT = 3000;
const SITE_NAME = 'form input[name="app_name"]';
const SQL = 'CREATE TABLE story_check AS SELECT 6 * 7 AS result; SELECT result FROM story_check;';
const PSQL = 'psql -XAtq -U gitea -d gitea -v ON_ERROR_STOP=1';

const setup: Step[] = [
  {
    name: 'open',
    title: 'Open Cauldron',
    seconds: 90,
    async play(story) {
      // Ports stay in this browser. The preview and both containers use Cauldron's network.
      const editor = (story.editor = await story.open({ bridge: false }));
      note(story, 'the editor can be used');
      const view = await editor.webview('containers', 30_000);
      await view.waitForSelector('::-p-aria([name="Open Folder"][role="button"])', { visible: true });
      note(story, 'the first page is there');
      story.engine = await engineOf(editor.page);
      const hosts = new Set(editor.requests.map((url) => new URL(url).hostname));
      const others = [...hosts].filter((host) => !/(^|\.)cauldron\.localhost$/.test(host));
      return `Open Folder is available. Requests to ${others.length} other hosts`;
    },
  },
  {
    name: 'start',
    title: 'Open Gitea and PostgreSQL from Docker Awesome Compose',
    needs: ['open'],
    seconds: 400,
    async play({ editor, engine, person, ...story }) {
      const list = await editor!.webview('containers');
      const button = await list.$('::-p-aria([name="Open Folder"][role="button"])');
      if (!button) throw new Error('Missing Open Folder');
      const started = performance.now();
      await listOn(editor!.page).answer(list, async () => { await person!.click(button); }, SOURCE);
      await until('the project to open', () => new URL(editor!.page.url()).searchParams.get('project') === PROJECT, 60_000);
      const view = await editor!.webview('project', 60_000);
      const expected = readFileSync(join(SOURCE, 'compose.yaml'));
      if (!expected.equals(await projectFile(engine!, 'compose.yaml'))) throw new Error('The imported Compose file differs from the source');
      const rows = [DEV, 'gitea', 'db'];
      await until('all three project rows to show Running', async () => {
        const running = await view.$$eval('[data-row]:has([role="img"][aria-label="Running"])', (all) => all.map((row) => row.getAttribute('data-row')));
        if (running.length) note(story, 'the first container runs');
        return rows.every((name) => running.includes(`${PROJECT}/${name}`));
      }, 200_000);
      note(story, 'all containers run');
      return `The imported compose.yaml matches the source. All three containers are running after ${since(started)}`;
    },
  },
  {
    name: 'preview',
    title: 'Open Gitea on port 3000',
    needs: ['start'],
    seconds: 200,
    async play({ editor, person, ...story }) {
      const project = await editor!.webview('project');
      const port = await project.waitForSelector(`[data-row="${PROJECT}/gitea"] a[href="http://localhost:${PORT}/"]`, { visible: true });
      const clicked = await person!.click(port!);
      const app = await appAt(editor!, PORT, SITE_NAME, 150_000);
      if (!(await app.$('form input[name="db_host"]'))) throw new Error('Gitea setup has no database host field');
      note(story, 'Gitea setup is there');
      return `Gitea setup opened after ${since(clicked)}`;
    },
  },
  {
    name: 'use',
    title: 'Change the site title without installing Gitea',
    needs: ['preview'],
    async play({ editor, person }) {
      const app = await appAt(editor!, PORT, SITE_NAME);
      const title = 'Local repositories';
      await app.waitForFunction(() => document.readyState === 'complete');
      const field = await app.waitForSelector(SITE_NAME, { visible: true });
      await field!.click({ count: 3 });
      const selected = await field!.evaluate((element) => {
        const input = element as HTMLInputElement;
        return input === document.activeElement && input.selectionStart === 0 && input.selectionEnd === input.value.length;
      });
      if (!selected) throw new Error('The site title was not selected');
      await person!.type(title);
      const value = await app.$eval(SITE_NAME, (field) => (field as HTMLInputElement).value);
      if (value !== title) throw new Error('The site title did not match the typed text');
      return 'The setup form shows the new title. No settings were submitted';
    },
  },
  {
    name: 'network',
    title: 'View the project network and reach Gitea by service name',
    needs: ['preview'],
    async play({ editor, engine }) {
      const project = await inFront(editor!.page);
      await project.command('workbench.action.focusFirstEditorGroup');
      await project.command('cauldron.showNetwork');
      const view = await editor!.webview('map');
      for (const name of [DEV, WEB, DB]) {
        await view.waitForSelector(`button[aria-label^="${name}, "][aria-label*="Running"]`, { visible: true, timeout: 15_000 });
      }
      // A connection between the services, independent of the published port and the browser's cache.
      await run(engine!, DB, `wget -qO- http://gitea:${PORT}/ | grep -q 'name="app_name"'`);
      return 'Live Network shows all three containers. The db container fetched the setup form from gitea:3000';
    },
  },
  {
    name: 'edit',
    title: 'Save a SQL query in the project',
    needs: ['start'],
    seconds: 90,
    async play({ editor, engine, person }) {
      const project = await inFront(editor!.page);
      await project.command('workbench.action.focusFirstEditorGroup');
      await project.command('workbench.view.explorer');
      const source = await withText(project.view, '.explorer-folders-view .label-name', 'compose.yaml');
      if (!source) throw new Error('Missing compose.yaml in Explorer');
      await person!.click(source);
      await until('compose.yaml to open', async () => (await project.tabs()).includes('compose.yaml'));
      // The New File command waits for the name.
      await Promise.all([
        project.command('explorer.newFile'),
        (async () => {
          await project.view.waitForSelector('.explorer-folders-view .monaco-inputbox input:focus');
          await person!.type('check.sql');
          await editor!.press('Enter');
        })(),
      ]);
      await until('check.sql to open', async () => (await project.tabs()).includes('check.sql'));
      await person!.type(SQL);
      await editor!.save();
      await until('the query in the project volume', () => savedQuery(engine!), 30_000);
      return 'check.sql in the project volume matches the editor input';
    },
  },
  {
    name: 'terminal',
    title: 'Inspect the Compose services and query PostgreSQL',
    needs: ['start'],
    seconds: 150,
    async play({ editor, engine }) {
      const project = await inFront(editor!.page);
      await project.command('workbench.action.terminal.new');
      await shell(project, 'pwd', [`/workspaces/${PROJECT}`]);
      await shell(project, "docker ps --format '{{.Names}}'", [DEV, WEB, DB]);
      await ready(engine!);
      await shell(project, 'docker compose logs --tail 4 db', [/ready to accept connections/]);
      await shell(project, `docker exec ${DB} ${PSQL} -c 'SELECT current_database()'`, ['gitea']);
      return 'The project shell listed all three containers, read the database logs and queried the gitea database';
    },
  },
  {
    name: 'query',
    title: 'Run the saved SQL in PostgreSQL',
    needs: ['edit', 'terminal'],
    async play({ editor, engine }) {
      const project = await inFront(editor!.page);
      await shell(project, `docker exec -i ${DB} ${PSQL} < check.sql`, ['42']);
      await checkResult(engine!);
      return 'The terminal printed 42. A second database session read the same value';
    },
  },
];

function rewindStep(required: boolean): Step {
  return {
    name: 'rewind',
    title: required ? 'Restore a deleted row with Rewind' : 'Check Rewind support',
    needs: ['query'],
    seconds: 180,
    async play({ editor, engine, person }) {
      const project = await inFront(editor!.page);
      // Probe the same endpoint that controls whether VS Code offers this panel.
      const path = `${CAULDRON_PATH}/state`;
      const { status, body } = await engine!.connection.request({ method: 'GET', path });
      if (status !== 200) {
        const reason = messageIn(await new Response(body as ReadableStream<Uint8Array<ArrayBuffer>>).text());
        if (status !== 404 || reason !== `GET ${path} is not part of the API that wci supports`) {
          throw new Error(`Unexpected response to GET ${path} (HTTP ${status})`);
        }
        const message = `Rewind unsupported (GET ${path} returned HTTP ${status})`;
        if (required) throw new Error(message);
        await project.command('cauldron.timeline.focus');
        const panel = await project.view.$('.part.panel');
        if (!panel || !(await panel.isVisible())) throw new Error('Missing workbench panel');
        const offered = await panel.evaluate((element) =>
          (element as HTMLElement).innerText.includes('Rewind') ||
          [...element.querySelectorAll('[aria-label^="Rewind"], [id*="cauldron-timeline"]')].some((item) => item.checkVisibility()));
        if (offered) throw new Error('Rewind is visible without engine support');
        return `${message}. Rewind is hidden, no moment was saved or restored`;
      }
      await body.cancel();
      await project.command('cauldron.timeline.focus');
      const view = await editor!.webview('timeline', 10_000);
      const moment = 'Before row deletion';
      await listOn(editor!.page).press(view, 'Save Moment');
      await view.waitForSelector('input[aria-label="Name"]:focus');
      await person!.type(moment);
      await editor!.press('Enter');
      const saved = await until('the saved moment', () => withText(view, 'ol li', moment));
      const deleted = await sql(engine!, 'DELETE FROM story_check RETURNING result');
      if (deleted !== '42' || (await sql(engine!, 'SELECT count(*) FROM story_check')) !== '0') throw new Error('The query did not delete the saved row');
      await person!.click(saved);
      await listOn(editor!.page).press(view, 'Go Back');
      await until('Rewind to finish', () => withText(view, '[role="status"]', `Back at “${moment}”`), 60_000);
      await checkResult(engine!);
      return 'The table was empty after deletion. Rewind restored the row with value 42';
    },
  };
}

export const rewind = [...setup, rewindStep(true)];

export const community: Step[] = [
  ...setup,
  rewindStep(false),
  {
    name: 'reload',
    title: 'Reload the project and verify the preview, file and database',
    needs: ['preview', 'query'],
    seconds: 240,
    async play(story) {
      const editor = story.editor!;
      const started = performance.now();
      await editor.page.reload();
      // A suspended session waits for Resume before the engine will take a connection.
      const resume = '.cauldron-suspended-overlay[open] .cauldron-suspended-resume:not(:disabled)';
      const entry = await editor.page.waitForSelector(`${resume}, html:not([data-cauldron-suspended]) iframe.place.shown`, { visible: true });
      if (await entry!.evaluate((element) => element.matches('button'))) {
        if ((await entry!.evaluate((element) => element.textContent?.trim())) !== 'Resume') throw new Error('The suspended session cannot resume');
        await story.person!.click(entry!);
        note(story, 'Resume clicked');
      }
      const project = await inFront(editor.page);
      await until('check.sql to reopen', async () => (await project.tabs()).includes('check.sql'), 60_000);
      note(story, 'the project reopened');
      story.engine = await engineOf(editor.page);
      if (!(await savedQuery(story.engine))) throw new Error('The saved SQL changed on reload');
      await appAt(editor, PORT, SITE_NAME, 150_000);
      await ready(story.engine);
      await checkResult(story.engine);
      return `Gitea setup, check.sql and the saved database row returned after ${since(started)}`;
    },
  },
];

async function projectFile({ cauldron }: Engine, name: string): Promise<Uint8Array> {
  const environment = (await cauldron.environments.list()).find(({ name }) => name === PROJECT);
  if (!environment?.volume) throw new Error('Missing project volume');
  return cauldron.files.read({ volume: environment.volume }, `${environment.volumePath.replace(/\/$/, '')}/${name}`);
}

const savedQuery = async (engine: Engine) => new TextDecoder().decode(await projectFile(engine, 'check.sql')).trimEnd() === SQL;

// The temporary server during initdb only accepts local sockets.
const ready = (engine: Engine) => until('PostgreSQL to accept TCP connections', () => run(engine, DB, 'pg_isready -h 127.0.0.1 -U gitea -d gitea'), 60_000);

const sql = async (engine: Engine, query: string) => (await run(engine, DB, `${PSQL} -c '${query}'`)).trim();

async function checkResult(engine: Engine): Promise<void> {
  if ((await sql(engine, 'SELECT result FROM story_check')) !== '42') throw new Error('The saved database row is missing or changed');
}

let commands = 0;

/** Check the result of this command, not its echo or the previous prompt. */
async function shell(project: ProjectWindow, command: string, expected: (string | RegExp)[]): Promise<void> {
  const number = ++commands;
  const end = new RegExp(`^exit ${number} (\\d+)$`, 'm');
  const begin = `output ${number}`;
  await project.typeInTerminal(`echo ${begin}; ${command}; echo exit ${number} $?\r`);
  const text = await until(`the exit status of ${command}`, async () => {
    const text = await project.terminal();
    return end.test(text) && text;
  }, 30_000);
  const status = end.exec(text)!;
  if (status[1] !== '0') throw new Error(`Exit ${status[1]} from ${command}`);
  const lines = text.slice(0, status.index).split('\n');
  const first = lines.indexOf(begin);
  if (first < 0) throw new Error(`Missing start of output from ${command}`);
  const output = lines.slice(first + 1);
  for (const value of expected) {
    // Only the log text can wrap. Query results and container names must be complete lines.
    const found = typeof value === 'string' ? output.includes(value) : value.test(output.join(''));
    if (!found) throw new Error(`Missing ${value} from ${command}`);
  }
}
