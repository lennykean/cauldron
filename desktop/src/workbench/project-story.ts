// How a project comes to life: its files arrive, images are downloaded and built, and its containers start one after
// the other. The texts and events are those of docs/docker-api.md, and the times those of a good Mac. In the end, the
// containers really run in the simulation.

import type { CauldronClient, DockerClient, Environment, EnvironmentContainer, EnvironmentEvent } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';

export type NewEvent = EnvironmentEvent extends infer Event ? (Event extends EnvironmentEvent ? Omit<Event, 'time'> : never) : never;

/** What goes wrong. The name of a repository says it, for example `acme/broken`. */
const TROUBLES = ['broken', 'ends', 'no-image', 'needs-env', 'port', 'secret', 'offline', 'hollow'] as const;
type Trouble = (typeof TROUBLES)[number];

interface StoryOptions {
  docker: DockerClient;
  cauldron: CauldronClient;
  name: string;
  /** Less than 1 is faster than a good Mac. */
  pace: number;
  /** Each project has other ports, so that several can run: 3000, 3001 and so on. */
  number: number;
  tell(event: NewEvent): void;
  change(more: Partial<Environment>): void;
}

interface BuildStep {
  text: string;
  seconds: number;
  output?: string[];
  /** The step before all others downloads an image. */
  layers?: number[];
  fails?: boolean;
}

/** In MB, as they come over the network. */
const LAYERS = { python: [28.1, 1.3, 13.6, 0.4], node: [48.2, 1.7, 25.1], postgres: [28.1, 1.2, 4.6, 1.5, 8.1, 1.2, 104.3, 1.1] };

const NPM = [
  'npm http fetch GET 200 https://registry.npmjs.org/react-dom 212ms (cache miss)',
  'npm http fetch GET 200 https://registry.npmjs.org/vite 187ms (cache miss)',
  'npm http fetch GET 200 https://registry.npmjs.org/@babel%2fcore 96ms (cache miss)',
  'npm warn deprecated inflight@1.0.6: This module is not supported, and leaks memory.',
  '',
  'added 214 packages, and audited 215 packages in 16s',
  '61 packages are looking for funding',
  'found 0 vulnerabilities',
];
const PIP = [
  'Collecting fastapi==0.128.0 (from -r requirements.txt (line 1))',
  '  Downloading fastapi-0.128.0-py3-none-any.whl (103 kB)',
  'Collecting uvicorn[standard]==0.40.0 (from -r requirements.txt (line 2))',
  '  Downloading pydantic_core-2.41.5-cp313-cp313-manylinux_2_17_aarch64.whl (1.9 MB)',
  '  Downloading psycopg_binary-3.3.2-cp313-cp313-manylinux2014_aarch64.whl (4.4 MB)',
  'Installing collected packages: typing-extensions, sniffio, idna, fastapi, uvicorn',
  'Successfully installed fastapi-0.128.0 psycopg-3.3.2 uvicorn-0.40.0',
];
const NO_VERSION = ['ERROR: Could not find a version that satisfies the requirement fastapi==0.999 (from -r requirements.txt (line 1))', 'ERROR: No matching distribution found for fastapi==0.999'];
const NO_PASSWORD = ['Traceback (most recent call last):', '  File "/app/main.py", line 4, in <module>', '    from db import connect', '  File "/app/db.py", line 6, in <module>', '    PASSWORD = os.environ["DB_PASSWORD"]', "KeyError: 'DB_PASSWORD'"];

const FILES: Record<string, string> = {
  '/compose.yaml': 'services:\n  web:\n    build: web\n    ports: ["3000:3000"]\n    depends_on: [api]\n  api:\n    build: api\n    ports: ["8000:8000"]\n    env_file: .env\n  db:\n    image: postgres:17\n    env_file: .env\n',
  '/.env.example': '# The database of the shop\nDB_PASSWORD=change-me\nDB_NAME=shop\n',
  '/api/Dockerfile': 'FROM python:3.13-slim\nWORKDIR /app\nCOPY requirements.txt .\nRUN pip install --no-cache-dir -r requirements.txt\nCOPY . .\n',
  '/api/db.py': 'import os\n\nimport psycopg\n\nNAME = os.environ["DB_NAME"]\nPASSWORD = os.environ["DB_PASSWORD"]\n',
  '/web/Dockerfile': 'FROM node:24-slim\nWORKDIR /app\nCOPY package.json package-lock.json ./\nRUN npm ci\nCOPY . .\nCMD ["npm", "run", "dev"]\n',
};

/** Which commands the containers have in the simulation. The images are those that it has. */
const RUNS: Record<string, { image: string; command?: string[]; variables?: string[]; inside?: number; outside?: number }> = {
  dev: { image: 'node:24-alpine', command: ['sleep', '1000000'] },
  web: { image: 'node:24-alpine', command: ['sleep', '1000000'], inside: 3000, outside: 3000 },
  api: { image: 'python:3.13-alpine', command: ['python3', '-m', 'http.server', '8000'], inside: 8000, outside: 8000 },
  db: { image: 'postgres:17-alpine', variables: ['POSTGRES_PASSWORD=x', 'POSTGRES_DB=shop'], inside: 5432, outside: 5432 },
};

/** Tells one project. After a mistake, `run` goes on with what is missing. */
export class ProjectStory {
  readonly #options: StoryOptions;
  readonly #rows = new Map<string, EnvironmentContainer>();
  readonly #dev: string;
  #trouble: Trouble | undefined;
  #steps = 0;
  /** Those that have failed, and those that have waited for them. */
  readonly #givenUp = new Set<string>();
  /** When the first work on a container has begun. */
  readonly #started = new Map<string, number>();

  constructor(options: StoryOptions, address = '') {
    this.#options = options;
    this.#dev = `${options.name}-dev`;
    this.#trouble = TROUBLES.find((trouble) => address.endsWith(`/${trouble}`));
  }

  /** The containers as the API shows them. */
  get rows(): EnvironmentContainer[] {
    return [...this.#rows.values()];
  }

  /** Clones the files. Returns false if that is not possible. */
  async clone(address: string, { branch, password }: { branch?: string; password?: string }): Promise<boolean> {
    const { name } = this.#options;
    const [server, ...path] = address.split('/');
    const repository = path.join('/');
    const fail = (text: string, reason: 'login' | 'branch' | 'network') => {
      this.#step('files', 'error', text, { reason });
      this.#options.tell({ type: 'end', code: 1, error: text });
      return false;
    };
    this.#step('files', 'working', `Cloning ${address}`);
    await this.#sleep(0.5);
    if (this.#trouble === 'offline') return fail(`${server} cannot be reached. Git says: Could not resolve host: ${server}`, 'network');
    if (this.#trouble === 'secret' && password !== 'letmein') {
      return fail(password ? `${server} does not show ${repository} to ada. It does not exist, or ada may not see it.` : `${server} does not show ${repository} without a login. It is private, or it does not exist.`, 'login');
    }
    if (branch && branch !== 'main') return fail(`There is no branch ${branch} in ${address}.`, 'branch');
    for (let percent = 7; percent <= 100; percent += 7) {
      await this.#sleep(0.1);
      this.#log('git', `Receiving objects: ${String(percent).padStart(3)}% (${percent * 12}/1200)`);
      this.#step('files', 'working', `Cloning ${address}`, { current: percent, total: 100 });
    }
    await this.#fill();
    this.#step('files', 'done', `Cloned ${address}, branch main`);
    this.#options.change({ volume: name, git: { address: `https://${address}`, branch: 'main' } });
    return true;
  }

  /** Reads the archive of a folder to its end. */
  async copy(folder: string, input: ReadableStream<Uint8Array> | undefined, size: number | undefined): Promise<void> {
    let current = 0;
    for await (const { length } of input ?? new Blob([]).stream()) {
      current += length;
      this.#step('files', 'working', `Copying ${folder}`, { current, total: size });
    }
    await this.#fill();
    this.#step('files', 'done', `Copied ${folder}`);
    this.#options.change({ volume: this.#options.name });
  }

  async start(template: string): Promise<void> {
    await this.#fill();
    this.#step('files', 'done', `Made ${this.#options.name} from the template ${template}`);
    this.#options.change({ volume: this.#options.name });
  }

  async #fill(): Promise<void> {
    const { cauldron, docker, name } = this.#options;
    const volume = { volume: name };
    await docker.volumes.create({ Name: name });
    for (const folder of ['/api', '/web']) await cauldron.files.createFolder(volume, folder);
    for (const [path, text] of Object.entries(FILES)) await cauldron.files.write(volume, path, new TextEncoder().encode(text));
  }

  /** Reads what the project needs. With `filesOnly`, that is all. */
  plan(filesOnly: boolean): void {
    this.#options.change({ configuration: 'compose.yaml' });
    this.#step('configuration', 'done', 'compose.yaml: web, api and db. You work next to them, with Python and Node.js');
    const row = (name: string, more: Partial<EnvironmentContainer>) =>
      this.#rows.set(name, { name, service: name, isEnvironment: false, image: null, dockerfile: null, unusedDockerfile: null, container: null, state: filesOnly ? 'stopped' : 'waiting', text: filesOnly ? 'not started' : 'waits', since: Date.now(), ...more });
    row(this.#dev, { service: null, isEnvironment: true, languages: ['Python', 'Node.js'], image: 'python:3.13-slim' });
    row('web', { dockerfile: 'web/Dockerfile' });
    row('api', { dockerfile: 'api/Dockerfile' });
    row('db', { image: this.#trouble === 'no-image' ? 'postgres:177' : 'postgres:17' });
    this.#show();
  }

  /** A build without the cache downloads everything again. */
  buildAgain(): void {
    this.#trouble = undefined;
    this.#options.change({ imageProblem: undefined });
  }

  /** Makes and starts everything that does not run. */
  async run(): Promise<void> {
    const began = Date.now();
    this.#options.change({ used: began });
    const waiting = this.rows.filter(({ state }) => state !== 'running');
    for (const { name } of waiting) this.#set(name, { state: 'waiting', text: 'waits', problem: undefined, line: undefined, took: undefined, since: began });
    const work: Record<string, () => Promise<unknown>> = { [this.#dev]: () => this.#runDev(), api: () => this.#runApi(), db: () => this.#runDatabase(), web: () => this.#runWeb() };
    this.#givenUp.clear();
    this.#started.clear();
    const results = await Promise.allSettled(waiting.map(({ name }) => work[name]!().catch((error) => (this.#givenUp.add(name), Promise.reject(error)))));
    const failed = results.find((result) => result.status === 'rejected');
    if (!failed) this.#options.change({ took: Date.now() - began });
    this.#options.tell({ type: 'end', code: failed ? 1 : 0, ...(failed && { error: (failed.reason as Error).message }) });
    for (const { name } of this.rows.filter(({ state }) => state === 'waiting')) this.#set(name, { state: 'stopped', text: 'not started' });
    // Whoever tries again has repaired it.
    this.#trouble = undefined;
  }

  async #runDev(): Promise<void> {
    if (!this.#rows.get(this.#dev)!.container) {
      await this.#download(this.#dev, 'python:3.13-slim', [...LAYERS.python, ...LAYERS.node], 11);
      this.#set(this.#dev, { state: 'working', text: 'puts Python and Node.js together', since: Date.now() });
      await this.#sleep(1.4);
    }
    const container = await this.#start(this.#dev, 'dev', 0.6);
    this.#options.change({ container, state: 'running', image: 'python:3.13-slim' });
    if (this.#trouble === 'hollow') {
      const imageProblem = { text: 'Feature node:1 was not installed.', detail: '/usr/local/share/nvm/current/bin is missing' };
      this.#options.change({ imageProblem });
    }
  }

  async #runDatabase(): Promise<void> {
    if (this.#trouble === 'no-image') {
      await this.#sleep(1.2);
      return this.#fail('db', 'there is no postgres:177', { text: 'The newest is postgres:18.', range: { file: 'compose.yaml', line: 11, column: 5, endLine: 11, endColumn: 23 }, output: [], missing: null });
    }
    const isNew = !this.#rows.get('db')!.container;
    if (isNew) await this.#download('db', 'postgres:17', LAYERS.postgres, 14);
    if (this.#rows.get('api')!.problem?.missing) this.#set('db', { state: 'waiting', text: 'waits for .env' });
    await this.#until(() => !this.#rows.get('api')!.problem?.missing);
    const container = await this.#start('db', 'db', 0.3, { state: 'working', text: 'started, not ready yet' });
    await this.#sleep(isNew ? 9.8 : 1.4);
    this.#set('db', { state: 'running', text: 'healthy', container });
  }

  async #runWeb(): Promise<void> {
    if (!this.#rows.get('web')!.container) {
      await this.#build('web', 312, [
        { text: 'downloading node:24-slim', seconds: 9.1, layers: LAYERS.node },
        { text: 'WORKDIR /app', seconds: 0.1 },
        { text: 'COPY package.json package-lock.json ./', seconds: 0.3 },
        { text: 'RUN npm ci', seconds: 17, output: NPM },
        { text: 'COPY . .', seconds: 1.1 },
      ]);
    }
    await this.#waitFor('web', 'api');
    await this.#start('web', 'web', 2.4);
  }

  async #runApi(): Promise<void> {
    if (this.#trouble === 'needs-env') void this.#askForFile();
    if (!this.#rows.get('api')!.container) {
      const isBroken = this.#trouble === 'broken';
      await this.#build('api', 214, [
        { text: 'downloading python:3.13-slim', seconds: 4.6, layers: LAYERS.python },
        { text: 'WORKDIR /app', seconds: 0.1 },
        { text: 'COPY requirements.txt .', seconds: 0.4 },
        { text: 'RUN pip install --no-cache-dir -r requirements.txt', seconds: isBroken ? 5 : 12.2, output: isBroken ? [...PIP.slice(0, 1), ...NO_VERSION] : PIP, fails: isBroken },
        { text: 'COPY . .', seconds: 0.8 },
      ]);
    }
    if (this.#rows.get('api')!.problem?.missing) this.#set('api', { state: 'waiting', text: 'needs .env' });
    await this.#until(() => !this.#rows.get('api')!.problem?.missing);
    await this.#waitFor('api', 'db');
    if (this.#trouble === 'ends') return this.#endApi();
    await this.#start('api', 'api', 1.8);
  }

  /** It starts, and stops at once because something is missing. */
  async #endApi(): Promise<void> {
    const container = await this.#start('api', 'api', 0.6, { state: 'working', text: 'starts' }, ['sh', '-c', `${NO_PASSWORD.map((line) => `echo '${line.replaceAll("'", '"')}'`).join('; ')}; exit 1`]);
    this.#set('api', { container });
    this.#fail('api', 'ended with code 1', { text: 'ended with code 1', range: { file: 'api/db.py', line: 6, column: 5, endLine: 6, endColumn: 41 }, output: NO_PASSWORD, missing: null });
  }

  /** The question is there from the first moment on, and the builds do not wait for the answer. */
  async #askForFile(): Promise<void> {
    const { cauldron, name } = this.#options;
    const missing = { file: '.env', example: '.env.example' };
    this.#set('api', { problem: { text: 'compose.yaml needs .env, which is not there. There is a .env.example.', range: null, output: [], missing } });
    const isThere = async () => (await cauldron.files.list({ volume: name }, '/')).some((file) => file.name === '.env');
    while (!(await isThere())) await new Promise((resolve) => setTimeout(resolve, 200));
    this.#set('api', { problem: undefined });
  }

  async #waitFor(name: string, other: string): Promise<void> {
    const state = () => this.#rows.get(other)!.state;
    if (state() !== 'running') this.#set(name, { state: 'waiting', text: `waits for ${other}`, waitsFor: [other], since: Date.now(), parts: undefined, total: undefined, current: undefined });
    await this.#until(() => {
      if (this.#givenUp.has(other)) throw new Error(`${other} has failed`);
      return state() === 'running';
    });
  }

  async #until(isTrue: () => boolean): Promise<void> {
    while (!isTrue()) await new Promise((resolve) => setTimeout(resolve, 40));
  }

  /** Several layers at once, so the small ones are there early. */
  async #download(name: string, image: string, megabytes: number[], seconds: number, set = (more: Partial<EnvironmentContainer>) => this.#set(name, { state: 'working', text: `downloading ${image}`, ...more })): Promise<void> {
    const service = this.#rows.get(name)!.service ?? undefined;
    const sizes = megabytes.map((size) => Math.round(size * 1e6));
    const total = sizes.reduce((a, b) => a + b, 0);
    const ids = sizes.map((_, i) => `${name.length}${i}c4e9f2ab7`.padEnd(12, String(i)));
    const layer = (i: number, status: 'working' | 'done', text: string, current?: number) => this.#options.tell({ type: 'progress', id: ids[i]!, parent: `Image ${image}`, kind: 'layer', name: ids[i]!, status, text, current, total: current === undefined ? undefined : sizes[i] });
    this.#options.tell({ type: 'progress', id: `Image ${image}`, kind: 'image', name: image, service, status: 'working', text: 'Pulling' });
    ids.forEach((_, i) => layer(i, 'working', 'Pulling fs layer'));
    const steps = Math.ceil(seconds * 8);
    const since = Date.now();
    for (let step = 1; step <= steps; step++) {
      await this.#sleep(seconds / steps);
      const received = sizes.map((size) => Math.round(size * Math.min(1, step / steps / (0.25 + 0.75 * (size / Math.max(...sizes))))));
      received.forEach((current, i) => layer(i, current === sizes[i] ? 'done' : 'working', current === sizes[i] ? 'Pull complete' : 'Downloading', current));
      const parts = received.map((current, i) => ({ state: current === sizes[i] ? ('done' as const) : ('working' as const), current, total: sizes[i] }));
      set({ since, current: received.reduce((a, b) => a + b, 0), total, parts });
    }
    this.#options.tell({ type: 'progress', id: `Image ${image}`, kind: 'image', name: image, service, status: 'done', text: 'Pulled' });
  }

  async #build(service: string, megabytes: number, steps: BuildStep[]): Promise<void> {
    const began = Date.now();
    const partsAt = (now: number, progress = {}) => steps.map((_, i) => (i < now ? { state: 'done' as const } : i > now ? { state: 'waiting' as const } : { state: 'working' as const, ...progress }));
    for (const [i, { text, seconds, output = [], layers, fails }] of steps.entries()) {
      const short = text.replace(/^RUN /, '').replace(' --no-cache-dir', '');
      const words = `step ${i + 1} of ${steps.length}: ${short}`;
      const since = Date.now();
      this.#set(service, { state: 'working', text: words, since, parts: partsAt(i), current: undefined, total: undefined });
      if (layers) {
        await this.#download(service, text.replace('downloading ', ''), layers, seconds, ({ current, total }) => this.#set(service, { parts: partsAt(i, { current, total }) }));
        continue;
      }
      const digest = `sha256:${service}${++this.#steps}`;
      const vertex = { digest, name: `[${service} ${i}/${steps.length - 1}] ${text}`, started: new Date().toISOString() };
      this.#options.tell({ type: 'build', service, vertexes: [vertex], now: { name: vertex.name, started: since } });
      for (const line of output) {
        await this.#sleep(seconds / output.length);
        this.#options.tell({ type: 'build', service, logs: [{ vertex: digest, stream: 1, data: new TextEncoder().encode(`${line}\n`).toBase64(), timestamp: new Date().toISOString() }], now: { name: vertex.name, started: since, output: line } });
        if (line) this.#set(service, { line });
      }
      if (!output.length) await this.#sleep(seconds);
      if (fails) {
        this.#fail(service, `${words.replace(':', ' failed:')}`, { text: `${text} ended with code 1`, range: { file: `${service}/Dockerfile`, line: i + 1, column: 1, endLine: i + 1, endColumn: 51 }, output: output.slice(-2), missing: null });
      }
      this.#options.tell({ type: 'build', service, vertexes: [{ ...vertex, completed: new Date().toISOString() }] });
    }
    this.#set(service, { line: `Built in ${Math.round((Date.now() - began) / 1000)} s, ${megabytes} MB.`, parts: undefined });
  }

  /** `more` is what it says when its program runs. */
  async #start(name: string, kind: string, seconds: number, more: Partial<EnvironmentContainer> = { state: 'running', text: 'runs' }, command?: string[]): Promise<string> {
    const { docker, name: project } = this.#options;
    const row = this.#rows.get(name)!;
    this.#set(name, { state: 'working', text: 'starts', current: undefined, total: undefined, parts: undefined, waitsFor: undefined, since: Date.now() });
    const { image, variables = [], inside, outside, ...own } = RUNS[kind]!;
    const id = row.container ?? (await this.#create(name, image, command ?? own.command, variables, inside, outside));
    try {
      await docker.containers.start(id);
    } catch (error) {
      this.#set(name, { container: id });
      return this.#fail(name, messageOf(error), { text: messageOf(error), range: null, output: [], missing: null });
    }
    this.#set(name, { container: id });
    await this.#sleep(seconds);
    this.#set(name, { ...more, since: Date.now() });
    this.#options.change({ project });
    return id;
  }

  async #create(name: string, Image: string, Cmd: string[] | undefined, Env: string[], inside?: number, outside?: number): Promise<string> {
    const { docker, name: project, number } = this.#options;
    const service = this.#rows.get(name)!.service;
    const port = String((outside ?? 0) + number - (this.#trouble === 'port' ? 1 : 0));
    const { Id } = await docker.containers.create({
      name: service ? `${project}-${service}-1` : name,
      Image,
      Cmd,
      Env,
      Labels: service ? { 'com.docker.compose.project': project, 'com.docker.compose.service': service } : { 'cauldron.environment': project },
      ...(inside && { ExposedPorts: { [`${inside}/tcp`]: {} }, HostConfig: { PortBindings: { [`${inside}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: port }] } } }),
    });
    return Id;
  }

  /** Somebody else has started or stopped its container. */
  follow(container: string, state: 'running' | 'stopped' | 'failed', text: string): void {
    const row = this.rows.find((row) => row.container === container);
    if (!row || row.state === 'working' || row.state === 'failed' || row.state === state) return;
    this.#set(row.name, { state, text, since: Date.now() });
  }

  async stop(): Promise<void> {
    const { docker } = this.#options;
    await Promise.all(this.rows.map(({ container }) => container && docker.containers.stop(container)));
    this.#options.change({ state: 'exited' });
    this.#options.tell({ type: 'end', code: 0 });
  }

  async remove(volumes: boolean): Promise<void> {
    const { docker, name } = this.#options;
    await Promise.all(this.rows.map(({ container }) => container && docker.containers.remove(container, { force: true })));
    if (volumes) await docker.volumes.remove(name).catch(() => {});
  }

  #fail(name: string, text: string, problem: EnvironmentContainer['problem']): never {
    this.#set(name, { state: 'failed', text, problem, since: Date.now() });
    throw new Error(`${name}: ${problem!.text}`);
  }

  #sleep(seconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, seconds * 1000 * this.#options.pace));
  }

  #log(name: string, text: string): void {
    this.#options.tell({ type: 'log', container: '', name, service: '', stream: 'stdout', text });
  }

  #step(step: 'files' | 'configuration', status: 'working' | 'done' | 'error', text: string, more = {}): void {
    this.#options.tell({ type: 'step', step, status, text, ...more });
  }

  #set(name: string, more: Partial<EnvironmentContainer>): void {
    const row = this.#rows.get(name)!;
    // The numbers belong to what it did before.
    const isNew = more.text !== undefined && more.text !== row.text;
    const next = { ...row, ...(isNew && more.state !== 'failed' && { current: undefined, total: undefined, parts: undefined }), ...more };
    if (next.state === 'working' && !this.#started.has(name)) this.#started.set(name, Date.now());
    if (next.state === 'running' && this.#started.has(name)) {
      next.took = Date.now() - this.#started.get(name)!;
      this.#started.delete(name);
    }
    this.#rows.set(name, next);
    this.#show();
  }

  #show(): void {
    this.#options.tell({ type: 'containers', containers: this.rows });
  }
}
