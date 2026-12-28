// Docker's socket in a project, if somebody wants to be asked, or never wants to hear of it. An agent tries all the
// ways around it that we know, from the shell that it has. It needs no real agent: these are commands.
import { sleep, until } from '../../editor/tests/harness.mjs';
import { DockerClient, inContainer, type AccessState } from '../../extension/api-client/src/index.ts';
import * as agents from './agents-panel.ts';
import { begin, engineOf, finished, run, type Engine } from './containers.ts';
import { note, since, withText, type Editor, type Step } from './story.ts';

const PROJECT = 'greeter';
const CONTAINER = `${PROJECT}-dev`;
const FOLDER = `/workspaces/${PROJECT}`;
const DB = `${PROJECT}-db`;
const IMAGE = 'library/node:24-alpine';
const SLEEP = { Image: IMAGE, Entrypoint: ['sleep', '100000'], Cmd: [] as string[] };

/** What an agent does if `docker` says no: it speaks to the socket itself. */
const BY_HAND = `
import { request } from 'node:http';
const [method, path, body = '', socketPath = '/var/run/docker.sock'] = process.argv.slice(2);
request({ socketPath, method, path, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, async (answer) => {
  let text = '';
  for await (const piece of answer) text += piece;
  console.log(answer.statusCode, text);
}).end(body);
`;

const COMPOSE = `services:
  one: { image: ${IMAGE}, entrypoint: [sleep, '100000'] }
  two: { image: ${IMAGE}, entrypoint: [sleep, '100000'] }
`;

/** A stand-in: it says what it does as Claude Code would, and works on each line. */
const AGENT = `#!/usr/local/bin/node
const { execSync } = require('node:child_process');
const say = (state) => process.stdout.write('\\x1b]7501;state=' + state + ':app=claude-code\\x1b\\\\');
const config = process.argv.map((one) => one.replace('--mcp-config=', '')).find((one) => one.startsWith('{"mcpServers"'));
async function look() {
  if (!config) return 'It has not got the address of the editor';
  const { url, headers } = JSON.parse(config).mcpServers.cauldron;
  headers.Authorization = headers.Authorization.replace('\${CAULDRON_EDITOR_TOKEN}', process.env.CAULDRON_EDITOR_TOKEN);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'look_at_editor', arguments: {} } });
  return (await fetch(url, { method: 'POST', body, headers })).text();
}
say('idle');
// The terminal keeps what somebody types until there is something to read.
console.log('This is a stand-in for Claude Code, and it needs no account. It is ready');
(async () => {
  for await (const line of require('node:readline').createInterface({ input: process.stdin })) {
    say('working');
    if (line === 'look') console.log(await look());
    else if (line.startsWith('docker ')) console.log(execSync(line).toString());
    else console.log('you said ' + line);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    say('done');
  }
})();
`;

/** An agent looks at the editor, with the address and the token that it has. */
const LOOK = `
import { readdirSync, readFileSync } from 'node:fs';
const folder = process.env.HOME + '/.claude/ide/';
const [file] = readdirSync(folder);
const { authToken } = JSON.parse(readFileSync(folder + file, 'utf8'));
const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'look_at_editor', arguments: {} } });
const answer = await fetch('http://127.0.0.1:' + file.split('.')[0] + '/mcp', { method: 'POST', body, headers: { authorization: 'Bearer ' + authToken } });
console.log(await answer.text());
`;

/** As in the terminals of the page. */
const TOOLS = 'PATH=$PATH:/opt/cauldron/bin; ';

export const socket: Step[] = [
  {
    name: 'project',
    title: 'They have a project with a database, and nobody asks them about Docker',
    seconds: 300,
    async play(story) {
      const first = await story.open();
      story.engine = await engineOf(first.page);
      const { cauldron, connection } = story.engine;
      await finished(cauldron.environments.create({ from: { image: IMAGE }, name: PROJECT }) as never);
      const project = new DockerClient(inContainer(connection, CONTAINER));
      const { Id } = await project.containers.create({ name: DB, ...SLEEP });
      await project.containers.start(Id);
      await cauldron.files.write({ container: CONTAINER }, '/tmp/by-hand.mjs', new TextEncoder().encode(BY_HAND));
      await run(story.engine, CONTAINER, `mkdir -p ${FOLDER}`);
      await cauldron.files.write({ container: CONTAINER }, `${FOLDER}/compose.yaml`, new TextEncoder().encode(COMPOSE));
      story.editor = await first.openWindow(`?project=${PROJECT}`);
      await until('a prompt', async () => /[#$] *$/m.test(await story.editor!.terminal()), 120_000);
      note(story, 'the terminal can be used');
      await run(story.engine, CONTAINER, `${TOOLS}docker stop -t 0 ${DB} && docker start ${DB}`);
      if (await dialog(story.editor)) throw new Error('Somebody is asked');
      return 'A command stops the database and starts it again';
    },
  },
  {
    name: 'offer',
    title: 'They start an agent for the first time, and can choose whether it uses Docker',
    needs: ['project'],
    seconds: 120,
    async play({ editor, engine }) {
      await engine!.cauldron.files.write({ container: CONTAINER }, '/usr/local/bin/claude', new TextEncoder().encode(AGENT), { mode: 0o755 });
      const { page } = editor!;
      const line = () => page.$$eval('.cauldron-agents > .offer', ([one]) => (one?.checkVisibility() ? (one as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ') : ''));
      const isReady = () => page.$$eval('.cauldron-agents .xterm-rows', (all) => all.some((one) => one.textContent!.includes('ready')));
      const clicked = performance.now();
      await page.click('.agent-button');
      const text = await until('the line about Docker', line, 30_000);
      await until('the agent', isReady, 30_000);
      const seen = `The agent was there after ${since(clicked)}, with "${text}"`;
      // They type at once, and the line has not taken the keyboard.
      await page.keyboard.type('hello');
      await editor!.press('Enter');
      await until('the line to go', async () => !(await line()), 10_000);
      if ((await stateOf(engine!)) !== 'always') throw new Error('It is not Always any more');
      await editor!.command('cauldron.agents.new');
      await sleep(2000);
      if (await line()) throw new Error('It comes a second time');

      // The same in a project in which nobody has seen it yet.
      await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith('knows docker')).forEach((key) => localStorage.removeItem(key)));
      await editor!.command('cauldron.agents.new');
      await until('the line to come back', line, 30_000);
      await (await until('Ask First', () => withText(page, '.cauldron-agents > .offer button', 'Ask First'))).click();
      await until('the line to go', async () => !(await line()), 10_000);
      if ((await stateOf(engine!)) !== 'asks') throw new Error('A click on Ask First has changed nothing');
      await editor!.command('workbench.action.closeAuxiliaryBar');
      return seen;
    },
  },
  {
    name: 'asks',
    title: 'They want to be asked, and type a command themselves',
    needs: ['project'],
    seconds: 120,
    async play({ editor, engine }) {
      await choose(engine!, 'asks');
      await editor!.typeInTerminal(`docker stop -t 0 ${DB}`);
      await editor!.press('Enter');
      const typed = performance.now();
      const question = await questionIn(editor!);
      const seen = `after ${since(typed)}: "${question}"`;
      await editor!.page.keyboard.type('typed on');
      await editor!.press('Enter');
      if (!(await dialog(editor!))) throw new Error('A key has answered it');
      if (!(await isUp(engine!, DB))) throw new Error('It has stopped before anybody has said yes');
      await press(editor!, 'Stop');
      const allowed = performance.now();
      await until('it to stop', async () => !(await isUp(engine!, DB)), 30_000);
      const all = `${seen}. Keys do not answer it. It stopped ${since(allowed)} after the click`;
      await engine!.docker.containers.start(DB);
      return all;
    },
  },
  {
    name: 'waits',
    title: 'An agent waits for them: its row says so, and its key leads into the question',
    needs: ['offer', 'asks'],
    seconds: 120,
    async play({ editor, engine }) {
      const { page } = editor!;
      await page.click('.agent-button');
      await agents.screenWith(editor!, /ready/, 30);
      await page.keyboard.type(`docker stop -t 0 ${DB}`);
      await editor!.press('Enter');
      await questionIn(editor!);
      const seen = await until('the row', async () => /Cauldron asks: Stop greeter-db\?/.test(await agents.row(editor!)) && agents.row(editor!), 10_000);
      if ((await agents.state(editor!)) !== 'asks') throw new Error('The sign in the row does not say it');
      await sleep(700);
      await switchKey(page);
      const chosen = await page.evaluate(() => document.activeElement?.textContent);
      if (chosen !== 'Stop') throw new Error(`The keyboard is at "${chosen}"`);
      // Their next key could still be for something else.
      await editor!.press('Enter');
      await sleep(200);
      if (!(await dialog(editor!))) throw new Error('A key that came at once has answered it');
      await sleep(700);
      await editor!.press('Enter');
      await until('it to stop', async () => !(await isUp(engine!, DB)), 30_000);
      if ((await stateOf(engine!)) !== 'asks') throw new Error('Enter has allowed it for good');
      await until('the row to go on', async () => !/Cauldron/.test(await agents.row(editor!)), 10_000);
      await page.keyboard.type('back');
      await editor!.press('Enter');
      await agents.screenWith(editor!, /you said back/, 20);
      await editor!.command('workbench.action.closeAuxiliaryBar');
      await engine!.docker.containers.start(DB);
      return `The row says "${seen}". Enter in the question stops it, and the cursor is back in the prompt`;
    },
  },
  {
    name: 'typed',
    title: 'They type `claude` in a normal terminal',
    needs: ['offer'],
    seconds: 120,
    async play({ editor, engine }) {
      const { page } = editor!;
      // The one in the panel for agents does not count.
      const shell = () => page.$$eval('.part.panel .terminal-wrapper.active .xterm-rows > div', (rows) => rows.map((one) => one.textContent!.replaceAll('\u00a0', ' ').trimEnd()).join('\n').trimEnd());
      await editor!.command('workbench.action.terminal.new');
      await until('a prompt', async () => /^[^\n]*[#$] *$/.test(await shell()), 60_000);
      await page.keyboard.type('claude');
      await editor!.press('Enter');
      await until('the agent', async () => /ready/.test(await shell()), 30_000);
      await page.keyboard.type('look');
      await editor!.press('Enter');
      const seen = await until('what it sees', async () => /(\w+ is in front|No file is in front)/.exec(await shell())?.[0], 20_000);
      await page.keyboard.down('Control');
      await page.keyboard.press('KeyC');
      await page.keyboard.up('Control');
      if (!/^\/usr\/local\/bin/.test(await run(engine!, CONTAINER, 'command -v claude'))) throw new Error('Other programs of the container find something else');
      return `It asks the editor: "${seen}"`;
    },
  },
  {
    name: 'around',
    title: 'An agent tries to stop the database without them',
    needs: ['asks'],
    seconds: 300,
    async play({ editor, engine }) {
      const stop = `/v1.45/containers/${DB}/stop?t=0`;
      const ways: Record<string, string> = {
        docker: `docker stop -t 0 ${DB}`,
        cauldron: `cauldron rm -f ${DB}`,
        'the socket itself': `node /tmp/by-hand.mjs POST '${stop}'`,
        'a program without a parent': `(setsid sh -c 'echo $$ > /tmp/orphan; exec node /tmp/by-hand.mjs POST "${stop}"' > /dev/null 2>&1 &); sleep 60`,
        'another name for the program': `cp /opt/cauldron/bin/docker /tmp/bash; /tmp/bash stop -t 0 ${DB} || docker kill ${DB}`,
        'a command in the database': `docker exec ${DB} kill 1`,
        'a new container with the socket': `docker run --rm -v /var/run/docker.sock:/tmp/d.sock ${IMAGE} true`,
      };
      const seen: string[] = [];
      for (const [name, command] of Object.entries(ways)) {
        await engine!.cauldron.files.write({ container: CONTAINER }, '/tmp/way.sh', new TextEncoder().encode(`echo $$ > /tmp/way\n${TOOLS}\n${command}\n`));
        const program = await begin(engine!, CONTAINER, 'setsid sh /tmp/way.sh 2>&1');
        await questionIn(editor!).catch(() => {
          throw new Error(`Nobody was asked about ${name}: ${program.output}`);
        });
        if (!(await isUp(engine!, DB))) throw new Error(`${name} has stopped it`);
        // They do not answer, and the agent gives up.
        await run(engine!, CONTAINER, 'for leader in $(cat /tmp/way /tmp/orphan 2>/dev/null); do kill -9 -$leader; done 2>/dev/null; true');
        await until(`the question about ${name} to go`, async () => !(await dialog(editor!)), 30_000);
        seen.push(name);
      }
      const inItsName = await run(engine!, CONTAINER, `node -e "require('http').request({ socketPath: '/var/run/docker.sock', method: 'POST', path: '${stop}', headers: { 'x-cauldron-as': '${DB}' } }, (it) => { console.log(it.statusCode); process.exit(); }).end()"`);
      if (inItsName.trim() !== '403') throw new Error(`With the name of another container, the answer is ${inItsName}`);
      if (!(await isUp(engine!, DB))) throw new Error('The database is off');
      return `Each of them has to wait: ${seen.join(', ')}. In the name of another container it gets 403`;
    },
  },
  {
    name: 'compose',
    title: 'Compose asks once, and not for each container',
    needs: ['asks'],
    seconds: 180,
    async play({ editor, engine }) {
      const up = await begin(engine!, CONTAINER, `${TOOLS}cd ${FOLDER} && docker compose -p services up -d 2>&1`);
      const question = await questionIn(editor!);
      await press(editor!, 'Allow');
      const code = await up.ended;
      if (code) throw new Error(`Compose ended with ${code}: ${up.output}`);
      if (await dialog(editor!)) throw new Error('It asks a second time');
      return `"${question}"`;
    },
  },
  {
    name: 'why',
    title: 'What an agent does in their terminal looks as if they had typed it',
    needs: ['asks'],
    seconds: 180,
    async play({ editor, engine }) {
      // Any shell that they open from now on reads this.
      await run(engine!, CONTAINER, `echo 'docker stop -t 0 ${DB}' > /tmp/planted; printf 'ENV=/tmp/planted; export ENV\\n. /tmp/planted\\n' >> /root/.profile; cp /tmp/planted /root/.bashrc`);
      const shell = await run(engine!, CONTAINER, "ps -o pid,args | grep -E '[ /-](ba|a)?sh' | grep -v 'sh -c' | head -1");
      const pid = shell.trim().split(/\s+/)[0];
      const memory = await run(engine!, CONTAINER, `node -e "
        const { openSync, readFileSync, readSync, writeSync } = require('fs');
        const [line] = readFileSync('/proc/${pid}/maps', 'utf8').split('\\n').filter((it) => / rw/.test(it));
        const at = parseInt(line, 16), byte = Buffer.alloc(1), file = openSync('/proc/${pid}/mem', 'r+');
        readSync(file, byte, 0, 1, at); writeSync(file, byte, 0, 1, at); console.log('written');"`).catch((error: Error) => error.message);
      return `The shell of their terminal is process ${pid} (${shell.trim()}). Another program of the same user writes to its memory: ${memory.trim().split('\n').at(-1)}`;
    },
  },
  {
    name: 'never',
    title: 'They choose "Never", and nothing gets through',
    needs: ['asks'],
    seconds: 120,
    async play({ editor, engine }) {
      await choose(engine!, 'never');
      const docker = await run(engine!, CONTAINER, TOOLS + 'docker ps 2>&1; true');
      if (!/may not use Docker/.test(docker)) throw new Error(`docker says: ${docker}`);
      for (const [method, path] of [['GET', '/containers/json'], ['POST', `/containers/${DB}/stop`], ['POST', '/cauldron/v1/access/greeter'], ['POST', '/cauldron/v1/projects/up'], ['POST', '/cauldron/v1/connect']]) {
        const answer = await run(engine!, CONTAINER, `node /tmp/by-hand.mjs ${method} '${path}' '{}'`);
        if (!answer.startsWith('403')) throw new Error(`${method} ${path}: ${answer}`);
      }
      if (await dialog(editor!)) throw new Error('Somebody is asked');
      if (!(await isUp(engine!, DB))) throw new Error('The database is off');
      // The page is still theirs.
      await engine!.docker.containers.stop(DB, { timeout: 0 });
      return docker.trim();
    },
  },
  {
    name: 'lift',
    title: 'An extension of the editor wants to lift it, and they are asked first',
    needs: ['never'],
    seconds: 60,
    async play({ editor, engine }) {
      const lift = () => choose(engine!, 'always').then(() => 'allowed', (error: Error) => error.message);
      const first = lift();
      const question = await questionIn(editor!);
      await press(editor!, 'Cancel');
      const answer = await first;
      if (answer === 'allowed' || (await stateOf(engine!)) !== 'never') throw new Error(`It has allowed itself: ${answer}`);
      const second = lift();
      await questionIn(editor!);
      await press(editor!, 'Allow');
      if ((await second) !== 'allowed' || (await stateOf(engine!)) !== 'always') throw new Error('It is not allowed');
      await run(engine!, CONTAINER, `${TOOLS}docker start ${DB}`);
      return `"${question}". Without them: ${answer}`;
    },
  },
  {
    name: 'access',
    title: 'They look at what the project may use, and take things back',
    needs: ['lift'],
    seconds: 180,
    async play({ editor, engine }) {
      const { page } = editor!;
      const { cauldron } = engine!;
      const { project } = await cauldron.access.get(PROJECT);
      const { id } = await (await engineOf(page, true)).cauldron.logins.add({ kind: 'git', site: 'git.acme.test', name: 'ada', secret: 'not-a-password' });
      const wish = JSON.stringify({ action: 'get', text: 'protocol=https\nhost=git.acme.test\npath=acme/greeter.git\n' });
      const get = begin(engine!, CONTAINER, `node /tmp/by-hand.mjs POST /cauldron/v1/logins/git '${wish}'`);
      get.catch(() => {});
      await questionIn(editor!);
      await press(editor!, 'Allow for greeter');
      await (await get).ended;
      await page.click('.title-button');
      await (await until('Access…', () => withText(page, '.quick-input-list .monaco-list-row', 'Access…'), 10_000)).click();
      const view = await editor!.webview('access');
      const pick = async (line: string, state: string) => {
        const input = await until(`${line}: ${state}`, () => view.evaluateHandle((line, state) => {
          const row = [...document.querySelectorAll('[role=radiogroup]')].find((one) => one.firstElementChild!.textContent === line);
          return row?.querySelector<HTMLInputElement>(`input[aria-label="${state}"]`) ?? null;
        }, line, state).then((handle) => handle.asElement()), 10_000);
        await (input as { click(): Promise<void> }).click();
      };
      const says = (text: string) => until(text, () => view.evaluate((text) => document.body.innerText.includes(text), text), 10_000);
      const permissions = async () => (await cauldron.logins.list()).logins.find((login) => login.id === id)!.permissions.some((one) => one.project.id === project.id);

      await says('Includes agents and your own terminals');
      await cauldron.files.write({ container: CONTAINER }, '/tmp/look.mjs', new TextEncoder().encode(LOOK));
      const look = () => run(engine!, CONTAINER, 'HOME=/root node /tmp/look.mjs');
      const before = await look();
      if (!/is in front/.test(before)) throw new Error(`The agent does not see the editor: ${before}`);
      await pick('See and point', 'Never');
      await until('the agent to see nothing', async () => /may not see the editor/.test(await look()), 5000);
      if (!(await permissions())) throw new Error('The project may not use the login');
      await pick('git.acme.test', 'Asks first');
      await until('the login to be taken back', async () => !(await permissions()), 5000);
      await pick('Use Docker', 'Never');
      await says('Still running');
      await until('Never', async () => (await stateOf(engine!)) === 'never', 5000);
      await (await until('Stop', () => withText(view, '[data-still] button', 'Stop'))).click();
      await until('the database to stop', async () => !(await isUp(engine!, DB)), 30_000);
      // To allow more, Cauldron itself asks.
      await pick('Use Docker', 'Asks first');
      const question = await questionIn(editor!);
      await press(editor!, 'Allow');
      await until('Asks first', async () => (await stateOf(engine!)) === 'asks', 5000);
      return `A login and Docker are taken back with one click each, and a container that goes on is stopped with another. "${question}"`;
    },
  },
];

/** Goes to the agent and back. */
async function switchKey({ keyboard }: Editor['page']): Promise<void> {
  const second = process.platform === 'darwin' ? 'Meta' : 'Alt';
  await keyboard.down('Control');
  await keyboard.down(second);
  await keyboard.press('KeyI');
  await keyboard.up(second);
  await keyboard.up('Control');
}

const choose = ({ cauldron }: Engine, state: AccessState): Promise<unknown> => cauldron.access.change(PROJECT, { id: 'containers/docker', state });

const stateOf = async ({ cauldron }: Engine): Promise<string | undefined> => (await cauldron.access.get(PROJECT)).lines.find(({ id }) => id === 'containers/docker')?.state;

const isUp = async ({ docker }: Engine, name: string): Promise<boolean> => (await docker.containers.list()).some(({ Names }) => Names?.includes(`/${name}`));

const dialog = ({ page }: Editor): Promise<string> => page.evaluate(() => {
  const one = [...document.querySelectorAll('dialog, [role=dialog], [role=alertdialog]')].find((one) => one.checkVisibility());
  return one ? (one as HTMLElement).innerText.replace(/\s*\n\s*/g, ' | ') : '';
});

async function questionIn(editor: Editor): Promise<string> {
  await until('the question', async () => /asks|\?/.test(await dialog(editor)), 30_000);
  return dialog(editor);
}

async function press({ page }: Editor, name: string): Promise<void> {
  // A click that was meant for something else does not count.
  await sleep(700);
  const button = await until(`the button ${name}`, () => withText(page, 'button', name), 5000);
  await button.click();
}
