// Somebody opens a project with a devcontainer.json. Cauldron does what the file says, and says what it leaves out.
//
//   . tools/env.sh && tools/build.sh
//   node tests/story/devcontainer.ts --out FOLDER [--only features]
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { openPage, sleep, until } from '../../editor/tests/harness.mjs';
import { builtBridge } from '../../server/bridge.ts';
import { cacheFolder } from '../src/paths.ts';
import { engineOf, finished, run } from './containers.ts';
import { listOn } from './list.ts';
import { inFront, withText } from './story.ts';

const { values: options } = parseArgs({ options: { out: { type: 'string', default: join(cacheFolder, 'story', 'devcontainer') }, only: { type: 'string' } } });
mkdirSync(options.out, { recursive: true });

const PLACE = '.devcontainer/devcontainer.json';
const FILE = {
  image: 'alpine:3.20.5',
  containerEnv: { TEAM: 'owls' },
  // Written for a PC. The second one cannot work anywhere but there.
  initializeCommand: { env: 'echo TEAM=owls > .env', pc: 'open -a Docker' },
  customizations: { vscode: { extensions: ['golang.go', 'ms-python.python'], settings: { 'editor.tabSize': 2 } } },
  postCreateCommand: 'touch /ready',
};

const started = performance.now();
const say = (text: string) => console.log(`${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${text}`);
// Debian's packages come from servers that no web page may read.
const editor = await openPage({ address: '', server: { bridge: builtBridge(), allow: ['127.0.0.1'] } });
const { page } = editor;
const { viewOf, text, press, clickRow } = listOn(page);
await page.setViewport({ width: 1385, height: 800 });
let pictures = 0;
const picture = (name: string) => page.screenshot({ path: join(options.out, `${++pictures}-${name}.png`) });
let code = 0;
try {
  if (options.only !== 'features') {
    await saysWhatItLeavesOut();
    await isTheUserOfTheImage();
    await hasTheOptionsOfTheFile();
    await isWhereTheFileWantsIt();
    await takesThePlaceOfAService();
    await hasItsNameAndItsProcessor();
  }
  await saysWhichFeatureIsNotThere();
  await addsFeatures();
} catch (error) {
  code = 1;
  say(`FAILED: ${error instanceof Error ? error.stack : error}`);
  await picture('failed').catch(() => {});
  console.log(editor.log.slice(-60).join('\n'));
}
await Promise.race([editor.close(), sleep(20_000)]);
process.exit(code);

async function saysWhatItLeavesOut(): Promise<void> {
  await make('notes', FILE);
  await go('notes');
  const view = await viewOf('project');
  await text(view, `Ignored in ${PLACE}: the settings of VS Code, open -a Docker, which does not work in a container`);
  await text(view, 'Recommended extensions: golang.go, ms-python.python');
  await picture('left-out');
  assert.equal((await run(await engineOf(page), 'notes-dev', 'ls /ready; echo $TEAM; cat .env')).trim(), '/ready\nowls\nTEAM=owls');
  say('the page of the project says what is left out, and the rest works');
  assert.deepEqual(await helpers(), [], 'the container that ran the commands for the PC is still there');
  say('what the file wants to do on the PC ran in a container of its own, which is gone');

  await press(view, 'Show');
  const window = await inFront(page);
  const field = '.extensions-viewlet .suggest-input-container .view-lines';
  await until('the list of extensions', async () => (await window.text(field)).replaceAll('\u00a0', ' ').includes('@id:golang.go @id:ms-python.python'), 30_000);
  await sleep(4000);
  await picture('extensions');
  say('the extensions that the file names are in the list where people install them, and none is installed');

  await press(view, 'Close');
  await until('it to go', async () => !(await view.evaluate(() => document.body.innerText.includes('Ignored in'))));
  // VS Code writes down after a moment what a view remembers.
  await sleep(3000);
  await go('notes');
  const again = await viewOf('project');
  await text(again, 'notes-dev');
  await sleep(2000);
  assert.ok(!(await again.evaluate(() => document.body.innerText.includes('Ignored in'))), 'it comes back after somebody has closed it');
  say('who has read it does not see it again after a reload');
}

/** The containers that only work on the files of a project. */
async function helpers(): Promise<string[]> {
  const all = await (await engineOf(page)).docker.containers.list({ all: true });
  return all.filter(({ Labels }) => Labels?.['cauldron.environment.helper'] !== undefined).map(({ Id, Names }) => Names?.[0] ?? Id);
}

/** The images of Microsoft run as root, and their label says that people work as somebody else. The file says nothing. */
async function isTheUserOfTheImage(): Promise<void> {
  const before = performance.now();
  await make('team', { image: 'mcr.microsoft.com/devcontainers/base:alpine' });
  say(`an image of Microsoft is there after ${((performance.now() - before) / 1000).toFixed(0)} s`);
  const engine = await engineOf(page);
  assert.equal((await run(engine, 'team-dev', 'whoami')).trim(), 'vscode');
  assert.equal((await run(engine, 'team-dev', 'cd /workspaces/team && touch mine && stat -c %U mine .devcontainer')).trim(), 'vscode\nvscode');
  await go('team');
  const project = await inFront(page);
  await until('a prompt', async () => /vscode/.test(await project.terminal()), 60_000);
  await project.typeInTerminal('whoami; pwd\n', /[$➜] *.*$/m);
  await until('the answer', async () => /^vscode\n\/workspaces\/team$/m.test(await project.terminal()), 30_000);
  await sleep(500);
  await picture('user-of-the-image');
  say('its terminal belongs to vscode, as the label of the image says, and so do the files');
}

/** Options of `docker run`, as they are in the files of real repositories. */
async function hasTheOptionsOfTheFile(): Promise<void> {
  await go();
  const runArgs = [
    ...['--cap-add=SYS_PTRACE', '--cap-add=NET_ADMIN', '--security-opt', 'seccomp=unconfined', '--init', '--name', 'mine', '--memory=12g', '--memory-swap=12g'],
    ...['--sysctl', 'net.ipv6.conf.all.disable_ipv6=1', '--ulimit', 'nofile=2000:3000', '--add-host=dex:127.0.0.1', '--add-host=host.docker.internal:host-gateway'],
    ...['--env-file', '.devcontainer/gone.env', '-e', 'GIT_EDITOR=code --wait', '-v', 'cache:/cache', '--platform=linux/amd64', '--gpus', 'all', '--net=host'],
  ];
  await make('args', { image: 'alpine:3.20.5', runArgs });
  const engine = await engineOf(page);
  const asked = 'ulimit -n; ulimit -Hn; grep dex /etc/hosts; echo $GIT_EDITOR; touch /cache/x && ls /cache; cat /proc/sys/net/ipv6/conf/all/disable_ipv6';
  assert.equal((await run(engine, 'args-dev', asked)).trim(), '2000\n3000\n127.0.0.1\tdex\ncode --wait\nx\n1');
  const { leftOut } = (await environment('args'))!;
  assert.deepEqual(leftOut, [{ from: PLACE, parts: ['runArgs --gpus all', 'runArgs --net host'] }]);
  say('the options for docker run count, and those that a browser cannot have are named');
}

/** A window that is open goes along when the file has another place for the project. */
async function isWhereTheFileWantsIt(): Promise<void> {
  await go();
  // After a page is loaded, it has another engine.
  const cauldron = async () => (await engineOf(page)).cauldron;
  const write = async (path: string, text: string) => (await cauldron()).files.write({ volume: 'placed' }, path, new TextEncoder().encode(text));
  const file = {
    image: 'alpine:3.20.5',
    workspaceMount: 'source=${localWorkspaceFolder},target=/src/${localWorkspaceFolderBasename},type=bind',
    workspaceFolder: '/src/${localWorkspaceFolderBasename}',
    containerEnv: { APP: '${containerWorkspaceFolder}/app' },
    mounts: ['source=${localWorkspaceFolder}/data,target=/data,type=bind'],
    postCreateCommand: 'touch made',
  };
  await volumeWith('placed', file);
  await (await cauldron()).files.createFolder({ volume: 'placed' }, '/data');
  await write('/data/one', '1');
  await write('/notes.txt', 'first\n');
  await finished((await cauldron()).environments.create({ from: { volume: 'placed' } }));
  await go('placed');
  const project = await inFront(page);
  await project.typeInTerminal('clear; pwd; echo *; ls /data; echo $APP\r');
  await until('the answer', async () => /^\/src\/placed\ndata made notes\.txt\none\n\/src\/placed\/app$/m.test(await project.terminal()), 30_000);
  await picture('placed');
  say('the project is in /src/placed, with a folder of its own at /data, as the file says');

  await write(`/${PLACE}`, JSON.stringify({ ...file, workspaceFolder: '/app', workspaceMount: undefined }));
  await finished((await cauldron()).environments.rebuild('placed'));
  await until('the window of the other folder', async () => (await inFront(page)).view !== project.view && (await (await inFront(page)).terminal()).includes('/app'), 60_000);
  const moved = await inFront(page);
  await moved.typeInTerminal('clear; pwd; cat notes.txt\r');
  await until('the answer', async () => /^\/app\nfirst$/m.test(await moved.terminal()), 30_000);
  say('after a rebuild it is in /app, and its window has come along');

  const row = await until('the file in the list', () => withText(moved.view, '.explorer-folders-view .monaco-list-row', 'notes.txt'));
  await row.click({ count: 2 });
  await until('the file', () => moved.view.$('.monaco-editor .view-lines'), 30_000);
  await moved.view.click('.monaco-editor .view-lines');
  await page.keyboard.type('second ');
  await until('it to be unsaved', () => moved.view.$('.tab.dirty'));
  await write(`/${PLACE}`, JSON.stringify(file));
  await finished((await cauldron()).environments.rebuild('placed'));
  await until('the question', async () => /The environment moved to \/src\/placed\b.*notes\.txt/.test(await moved.text('.notification-list-item-message')), 60_000);
  assert.ok(await moved.view.$('.tab.dirty'), 'what is not saved is gone');
  await picture('asks-before-it-goes-along');
  const button = await withText(moved.view, '.notifications-toasts .monaco-button', 'Reload');
  await button!.click();
  await until('the window of the first folder', async () => (await inFront(page)).view !== moved.view && (await (await inFront(page)).terminal()).includes('/src/placed'), 60_000);
  say('with something unsaved, it asks first');
}

/** The template of Microsoft for a project with a database, and one more service that calls the project. */
async function takesThePlaceOfAService(): Promise<void> {
  await go();
  const compose = `
services:
  app:
    build: { context: .., dockerfile: .devcontainer/Dockerfile }
    volumes: ['../..:/workspaces:cached']
    command: sleep infinity
    network_mode: service:db
    environment: { PGPASSWORD: owls }
  db:
    image: postgres:17-alpine
    restart: unless-stopped
    volumes: ['data:/var/lib/postgresql/data']
    environment: { POSTGRES_PASSWORD: owls }
    healthcheck: { test: [CMD, pg_isready, -U, postgres], interval: 2s, retries: 60 }
  proxy:
    image: alpine:3.20.5
    command: sleep infinity
  later:
    image: alpine:3.20.5
    command: sleep infinity
volumes:
  data:
`;
  await volumeWith('shop', {
    dockerComposeFile: 'docker-compose.yml',
    service: 'app',
    runServices: ['db', 'proxy'],
    workspaceFolder: '/workspaces/${localWorkspaceFolderBasename}',
    postStartCommand: 'mkdir -p /www && echo from-app > /www/index.html && httpd -p 8080 -h /www',
  });
  const { cauldron } = await engineOf(page);
  const write = (path: string, text: string) => cauldron.files.write({ volume: 'shop' }, path, new TextEncoder().encode(text));
  await write('/.devcontainer/docker-compose.yml', compose);
  await write('/.devcontainer/Dockerfile', 'FROM alpine:3.22\nRUN apk add --no-cache postgresql17-client busybox-extras\n');
  await finished(cauldron.environments.create({ from: { volume: 'shop' } }));
  await hasItsDatabase('CREATE TABLE owls (name text); INSERT INTO owls VALUES (\'Pigwidgeon\'); SELECT name FROM owls');
  await go('shop');
  const project = await inFront(page);
  // With the page, the engine and the database begin again.
  await project.typeInTerminal('until pg_isready -qh localhost; do sleep 1; done; clear; pwd; ls -A; psql -h localhost -U postgres -c "select name from owls"\r');
  await until('the answer', async () => /^\/workspaces\/shop\n\.devcontainer\n[^]*Pigwidgeon/m.test(await project.terminal()), 60_000);
  await isReachedByItsName();
  await picture('next-to-its-database');
  say('its terminal is where the service app would be, with the database at localhost, and others reach it as app');

  await finished((await engineOf(page)).cauldron.environments.rebuild('shop'));
  await hasItsDatabase('SELECT name FROM owls');
  await isReachedByItsName();
  await text(await viewOf('project'), 'later');
  await picture('project-with-services');
  say('after a rebuild the database is back at localhost, with what was in it');
}

/** The command for each start runs in the window of the project. */
async function isReachedByItsName(): Promise<void> {
  const engine = await engineOf(page);
  const served = await until('the page of app', () => run(engine, 'shop-proxy-1', 'wget -qO- http://app:8080').catch(() => undefined), 30_000);
  assert.equal(served.trim(), 'from-app');
}

async function hasItsDatabase(query: string): Promise<void> {
  const engine = await engineOf(page);
  const answer = await until('the database', () => run(engine, 'shop-dev', `psql -h localhost -U postgres -qtA -c "${query}"`).catch(() => undefined), 60_000);
  assert.equal(answer.trim(), 'Pigwidgeon');
  assert.match(await run(engine, 'shop-proxy-1', 'nc -z -w 5 db 5432 && echo open'), /open/);
  const later = (await environment('shop'))!.containers.find(({ name }) => name === 'later');
  assert.notEqual(later!.state, 'running', 'a service runs that the file does not name');
  const own = await engine.docker.containers.inspect('shop-dev');
  const db = await engine.docker.containers.inspect('shop-db-1');
  assert.equal(db.HostConfig!.NetworkMode, `container:${own.Id}`);
}

/** Two features of a registry, and one of the project. */
async function addsFeatures(): Promise<void> {
  // A reload in the middle would end what makes the project.
  await go();
  const { docker, cauldron } = await engineOf(page);
  await volumeWith('tools', {
    image: 'debian:bookworm-slim',
    features: { 'ghcr.io/devcontainers/features/node:1': { version: '22' }, 'ghcr.io/devcontainers/features/github-cli:1': {}, 'ghcr.io/devcontainers/features/docker-outside-of-docker:1': {}, './hello': { name: 'owls' } },
  });
  const about = { id: 'hello', version: '1.0.0', options: { name: { type: 'string', default: 'you' } }, containerEnv: { HELLO: 'yes' }, entrypoint: '/usr/local/bin/at-start' };
  const install = `#!/bin/sh
echo "echo hello $NAME" > /usr/local/bin/hello
echo 'id -un > /tmp/started' > /usr/local/bin/at-start
chmod +x /usr/local/bin/*
`;
  await cauldron.files.createFolder({ volume: 'tools' }, '/.devcontainer/hello');
  for (const [name, text] of [['devcontainer-feature.json', JSON.stringify(about)], ['install.sh', install]]) {
    await cauldron.files.write({ volume: 'tools' }, `/.devcontainer/hello/${name}`, new TextEncoder().encode(text));
  }
  const before = performance.now();
  const log = join(options.out, 'features.log');
  const made = finished(cauldron.environments.create({ from: { volume: 'tools' } }), (text) => appendFileSync(log, text));
  made.catch(() => {});
  await until('the features on the list', async () => (await environment('tools'))?.features?.length === 4, 60_000);
  assert.equal((await docker.images.list()).filter(({ RepoTags }) => RepoTags?.includes('tools-dev:latest')).length, 0, 'it was built before anybody could read it');
  await clickRow('tools');
  const view = await viewOf('project');
  await text(view, 'Runs as root during the build: hello from the environment; docker-outside-of-docker:1, github-cli:1, node:1 from ghcr.io/devcontainers/features');
  await picture('says-what-it-adds');
  say('the page of the project says what is added to its image, and from where, before it is built');
  await made;
  say(`node and gh are there after ${((performance.now() - before) / 1000).toFixed(0)} s`);
  const engine = await engineOf(page);
  const answers = await run(engine, 'tools-dev', 'bash -lc "node --version"; gh --version | head -1; hello; echo $HELLO; cat /tmp/started');
  const { imageProblem } = (await environment('tools'))!;
  if (!answers.startsWith('v22.')) {
    // The installer of nvm ends without an error when it could not install node. Only its text says why.
    const there = await run(engine, 'tools-dev', 'ls -la /usr/local/share/nvm /usr/local/share/nvm/versions/node /etc/profile.d; echo "$PATH"; bash -lc "echo \\$PATH" 2>&1; exit 0');
    appendFileSync(log, `\n== in the container\n${there}`);
    say(`node is not there. The page says: ${imageProblem?.text} ${log} has what the build has printed:\n${readFileSync(log, 'utf8').split('\n').filter((line) => /node|nvm|curl|sum|rror|ailed|ault/.test(line)).slice(0, 80).join('\n')}\n${there}`);
  }
  assert.match(answers, /^v22\..*\ngh version .*\nhello owls\nyes\nroot\s*$/);
  assert.equal(imageProblem, undefined);
  // This feature has an empty file and a link where Docker's socket comes.
  for (const socket of ['/var/run/docker.sock', '/var/run/docker-host.sock']) {
    assert.match(await run(engine, 'tools-dev', `docker -H unix://${socket} ps --format '{{.Names}}'`), /^tools-dev$/m, socket);
  }
  say('docker works in it, with the socket at both places of the feature');
  // Some images start a daemon of their own, which would put its socket here and then fail.
  assert.match(await run(engine, 'tools-dev', "whoami; rm -f /var/run/docker.sock 2>&1; docker ps --format '{{.Names}}'"), /^root\n.*busy\ntools-dev$/im);
  say('and nothing in the container can take the socket away');
  const unnamed = (await engine.docker.images.list()).filter(({ RepoTags }) => !RepoTags?.length);
  assert.equal(unnamed.length, 0, 'there is an image without a name');
  await text(await viewOf('project'), 'Recommended extensions: ms-azuretools.vscode-containers, dbaeumer.vscode-eslint');
  await picture('has-features');
  say('its programs run in the container, and so does what a feature starts');
}

/** Its script loses a download at first, and ends without an error. */
async function saysWhichFeatureIsNotThere(): Promise<void> {
  await go();
  const { docker, cauldron } = await engineOf(page);
  // From then on, its server answers. The first build is much faster than that.
  const answers = Date.now() + 150_000;
  await volumeWith('hollow', { image: 'alpine:3.20.5', features: { './late': { from: String(Math.floor(answers / 1000)) } } });
  const about = { id: 'late', version: '1.0.0', options: { from: { type: 'string', default: '0' } }, containerEnv: { PATH: '/opt/late/current/bin:${PATH}' } };
  // The folder is behind a link, as with nvm.
  const install = '#!/bin/sh\n[ $(date +%s) -ge $FROM ] || { echo "Failed to install late"; exit 0; }\nmkdir -p /opt/late/1/bin && ln -s /opt/late/1 /opt/late/current\n';
  await cauldron.files.createFolder({ volume: 'hollow' }, '/.devcontainer/late');
  for (const [name, text] of [['devcontainer-feature.json', JSON.stringify(about)], ['install.sh', install]]) {
    await cauldron.files.write({ volume: 'hollow' }, `/.devcontainer/late/${name}`, new TextEncoder().encode(text));
  }
  await finished(cauldron.environments.create({ from: { volume: 'hollow' } }));
  await clickRow('hollow');
  const says = 'Feature late was not installed.';
  await text(await viewOf('project'), says);
  await picture('feature-is-not-there');
  say('the page of the project says that a feature has brought nothing, although no build has failed');

  await sleep(Math.max(0, answers - Date.now()));
  const before = await viewOf('project');
  await finished(cauldron.environments.rebuild('hollow'));
  assert.equal((await environment('hollow'))!.imageProblem?.detail, '/opt/late/current/bin is missing', 'the cache has forgotten the step');
  const { Id } = await docker.containers.inspect('hollow-dev');
  // The extensions start again with the new container. Until then the old page is still there, and nobody hears a click on it.
  await until('the page of the new container', async () => (await viewOf('project', says)) !== before, 60_000);
  await press(await viewOf('project', says), 'Build Again');
  await until('another container', async () => (await environment('hollow'))?.container !== Id && (await environment('hollow'))?.state === 'running', 120_000);
  await until('the end', async () => (await environment('hollow'))?.operation?.ended, 60_000);
  assert.equal((await environment('hollow'))!.imageProblem, undefined);
  assert.match(await run(await engineOf(page), 'hollow-dev', 'ls -d /opt/late/current/bin'), /bin/);
  await until('the page without the warning', async () => !(await (await viewOf('project', 'hollow-dev')).evaluate((says: string) => document.body.innerText.includes(says), says)), 60_000);
  await picture('feature-is-there');
  say('an ordinary rebuild has the same image from the cache, and Build Again brings the feature');
}

async function environment(name: string) {
  const { cauldron } = await engineOf(page);
  return (await cauldron.environments.list()).find((environment) => environment.name === name);
}

/** Docker takes no capital letters in names of images, and many repositories have some. And some only have images for x86-64. */
async function hasItsNameAndItsProcessor(): Promise<void> {
  await go();
  await volumeWith('My.Shop', { build: { dockerfile: 'Dockerfile' } });
  const { cauldron } = await engineOf(page);
  const write = (path: string, text: string) => cauldron.files.write({ volume: 'My.Shop' }, path, new TextEncoder().encode(text));
  await write('/.devcontainer/Dockerfile', 'FROM --platform=linux/amd64 alpine:3.21\nRUN uname -m > /processor\n');
  await write('/compose.yaml', "services: { web: { build: { dockerfile_inline: 'FROM amd64/alpine:3.21' }, command: sleep 1000000, init: true } }");
  await finished(cauldron.environments.create({ from: { volume: 'My.Shop' } }));
  const engine = await engineOf(page);
  assert.equal((await run(engine, 'My.Shop-dev', 'cat /processor; uname -m')).trim(), 'x86_64\nx86_64');
  // This one has a base image that only exists for x86-64, and nobody says so.
  const [web] = await engine.docker.containers.list({ filters: { label: ['com.docker.compose.service=web'] } });
  assert.equal((await engine.docker.images.inspect(web!.ImageID)).Architecture, 'amd64');
  const { containers } = (await environment('My.Shop'))!;
  assert.deepEqual(containers.map(({ name, state }) => [name, state]), [['My.Shop-dev', 'running'], ['web', 'running']]);
  const images = (await engine.docker.containers.list()).flatMap(({ Image }) => (/^my/i.test(Image) ? Image : []));
  assert.deepEqual(images.sort(), ['my.shop-dev', 'my.shop-web']);
  await go('My.Shop');
  const project = await inFront(page);
  await project.typeInTerminal("clear; docker compose ps --format '{{.Service}} {{.State}}'\r");
  await until('the answer', async () => /^web running$/m.test(await project.terminal()), 30_000);
  await picture('capital-letters');
  say('a project with capital letters in its name has its own image, for x86-64, and its services');
}

/** A project with nothing but this file. */
async function make(name: string, file: object): Promise<void> {
  await volumeWith(name, file);
  const { cauldron } = await engineOf(page);
  await finished(cauldron.environments.create({ from: { volume: name } }));
}

async function volumeWith(name: string, file: object): Promise<void> {
  const { docker, cauldron } = await engineOf(page);
  await docker.volumes.create({ Name: name });
  await cauldron.files.createFolder({ volume: name }, '/.devcontainer');
  await cauldron.files.write({ volume: name }, `/${PLACE}`, new TextEncoder().encode(JSON.stringify(file, null, 2)));
}

/** Without a project, to the list of all. */
async function go(project?: string): Promise<void> {
  const address = new URL(page.url());
  if (project) address.searchParams.set('project', project);
  else address.searchParams.delete('project');
  await page.goto(address.href);
}
