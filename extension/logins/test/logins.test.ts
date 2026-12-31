import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ApiError, type EnvironmentNeed, type Login, type LoginAnswer, type LoginAsker, type LoginProblem, type LoginQuestion, type LoginWant } from '@cauldron/api-client';
import { oneAtATime, type DialogAnswer, type DialogContent, type DialogPlace } from '../src/dialog.ts';
import { computer } from '../../../desktop/src/model/computer.ts';
import { clean, code, named, partsOf, plain } from '../src/marks.ts';
import { OpenQuestions } from '../src/open-questions.ts';
import { readVariables } from '../src/needs.ts';
import { wordsForNext } from '../src/queue.ts';
import { showQuestions, type QuestionsOptions } from '../src/questions.ts';
import type { CodeLogin } from '../src/sign-in.ts';
import { accountAtGitHub, siteOf } from '../src/sites.ts';
import { sentence, wordsFor } from '../src/words.ts';

type GitWant = Extract<LoginWant, { kind: 'git' }>;

const push: LoginAsker = { project: { id: '1', name: 'shop' }, container: 'shop-dev', command: 'git push', startedBy: null, agent: null };
const login = (name: string): Login => ({ id: name[0]!, kind: 'git', site: 'git.example.com', repository: null, name, key: null, isSecret: true, value: null, created: 0, createdBy: null, permissions: [], used: null });
const [ada, bob] = [login('ada'), login('bob')];
const git = (more: Partial<GitWant> = {}): GitWant => ({ kind: 'git', site: 'git.example.com', repository: 'acme/shop', address: 'https://git.example.com/acme/shop.git', write: true, gives: false, account: null, realm: null, ...more });
const github = git({ site: 'github.com', address: 'https://github.com/acme/shop.git' });
const text = (text: string, prompt: 'text' | 'confirm' | 'none' = 'text'): LoginWant => ({ kind: 'text', text, prompt });

/** An engine that asks, and takes answers. */
class Engine {
  readonly answers: LoginAnswer[] = [];
  /** The questions that a window has said it shows. */
  readonly seen: string[] = [];
  /** What the server says about a new login. */
  finds: (secret: string) => LoginProblem | null = () => null;
  #open: LoginQuestion[] = [];
  #follower: ReadableStreamDefaultController<LoginQuestion[]> | undefined;
  #left = Promise.withResolvers<void>();

  readonly logins: QuestionsOptions['logins'] = {
    add: async (login) => {
      if ('secret' in login && login.secret === 'nonsense') throw new Error('This is not a private key');
      return { ...ada, id: 'new', kind: 'ssh', site: null, name: login.name, key: { text: `ssh-ed25519 AAAA ${login.name}`, fingerprint: 'SHA256:x' } };
    },
    followQuestions: async ({ signal } = {}) => new ReadableStream({
      start: (controller) => {
        this.#follower = controller;
        signal!.addEventListener('abort', () => controller.close());
        this.#tell();
      },
    }),
    answer: async (id, answer) => {
      const problem = answer.signIn ? this.finds(answer.signIn.secret) : null;
      this.answers.push(answer);
      if (!problem) this.withdraw(id);
      return problem;
    },
    seen: async (id) => void this.seen.push(id),
  };

  /** Resolves when it is not open any more. */
  ask(wants: LoginWant, more: Partial<LoginQuestion> = {}): Promise<void> {
    this.#left = Promise.withResolvers<void>();
    this.#open.push({ id: String(Math.random()), since: 0, asker: push, logins: [], isRefused: false, behind: 0, wants, ...more });
    this.#tell();
    return this.#left.promise;
  }

  withdraw(id?: string): void {
    this.#open = id ? this.#open.filter((question) => question.id !== id) : [];
    this.#left.resolve();
    this.#tell();
  }

  #tell = () => this.#follower?.enqueue([...this.#open]);
}

/** Somebody who answers in this order. */
let answers: ((content: DialogContent) => DialogAnswer | Promise<DialogAnswer>)[];
let shown: DialogContent[];
let places: DialogPlace[];
let sinceLastInput: number;
let stored: [string, string[]][];
let engine: Engine;
let end: AbortController;
let startCodeLogin: (() => CodeLogin) | undefined;
let open: number;

const press = (button: string, values: Record<string, string> = {}) => void answers.push(() => ({ button, values }));
const nothing = () => new Promise<never>(() => {});
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
/** GitHub, as far as a page can ask it. */
const get = (async (url: string, { headers = {} }: { headers?: Record<string, string> } = {}) => {
  if (url.endsWith('/meta')) return Response.json({ ssh_key_fingerprints: { SHA256_ED25519: 'abc+/=' } });
  return /right|gho_/.test(headers.Authorization!) ? Response.json({ login: 'ada' }) : Response.json({}, { status: 401 });
}) as unknown as typeof fetch;

beforeEach(() => {
  [answers, shown, places, sinceLastInput, stored, engine, end, startCodeLogin, open] = [[], [], [], 0, [], new Engine(), new AbortController(), undefined, 0];
  const showDialog = oneAtATime((place) => {
    places.push(place);
    assert.equal(++open, 1, 'only one dialog at a time');
    return {
      async ask(content) {
        // What goes on by itself needs no answer.
        if (content.progress && !answers.length) return nothing();
        shown.push(content);
        const answer = answers.shift();
        return answer ? answer(content) : nothing();
      },
      close: () => void open--,
    };
  });
  const store = async (name: string, files: readonly File[]) => void stored.push([name, files.map(({ name }) => name)]);
  void showQuestions({ logins: engine.logins, showDialog, store, sinceLastInput: () => sinceLastInput, isVisible: () => true, startCodeLogin: () => startCodeLogin?.(), get }, end.signal);
});
afterEach(() => {
  end.abort();
  assert.equal(open, 0);
});

it('others in the page know what waits, and what it asks', async () => {
  const waiting = new OpenQuestions();
  const seen: (string | undefined)[][] = [];
  waiting.addEventListener('change', () => seen.push(waiting.list.map(({ title }) => title)));
  const engine = new Engine();
  const show = oneAtATime(() => ({ ask: nothing, close: () => {} }));
  void showQuestions({ logins: engine.logins, showDialog: show, store: async () => {}, sinceLastInput: () => 0, isVisible: () => true, open: waiting }, end.signal);
  const asker = { ...push, agent: 'Claude Code', session: 's1' };
  void engine.ask({ kind: 'act', act: 'stop', what: 'shop-db', command: null, isSocket: false }, { asker, since: 7 });
  void engine.ask({ kind: 'act', act: 'start', what: 'shop-db', command: null, isSocket: false }, { asker });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(waiting.list, [{ asker, since: 7, title: 'Stop shop-db?' }, { asker, since: 0, title: undefined }], 'the second one waits behind the first');
  engine.withdraw();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual([waiting.list, seen.at(-1)], [[], []]);
});

it('projects take turns, and each dialog says who waits after it', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const engine = new Engine();
  const lines: string[] = [];
  let press = () => {};
  let isVisible = true;
  const show = oneAtATime(() => ({
    ask: ({ title }) => (lines.push(plain(title)), new Promise((resolve) => (press = () => resolve({ button: 'cancel', values: {} })))),
    sayNext: (text) => void (lines.at(-1) !== plain(text) && lines.push(plain(text))),
    close: () => {},
  }));
  void showQuestions({ logins: engine.logins, showDialog: show, store: async () => {}, sinceLastInput: () => 0, isVisible: () => isVisible }, end.signal);
  const stop = (what: string): LoginWant => ({ kind: 'act', act: 'stop', what, command: null, isSocket: false });
  const of = (name: string) => ({ ...push, project: { id: name, name }, agent: 'Claude Code' });
  void engine.ask(stop('a'), { id: 'a', asker: of('evil'), behind: 2 });
  void engine.ask(stop('b'), { id: 'b', asker: of('shop') });
  await settled();
  assert.deepEqual(lines, ['2 more questions wait, from evil.', 'Stop a?', '3 more questions wait: 2 from evil, 1 from shop.']);
  // Only the one in front gets older, and only while somebody can see it.
  assert.deepEqual(engine.seen, ['a']);
  t.mock.timers.tick(20_000);
  isVisible = false;
  t.mock.timers.tick(60_000);
  assert.deepEqual(engine.seen, ['a', 'a', 'a']);
  isVisible = true;
  // The next one of evil is there at once, and comes after that of shop.
  void engine.ask(stop('c'), { id: 'c', asker: of('evil'), behind: 1 });
  press();
  await settled();
  assert.deepEqual(lines.slice(-2), ['Stop b?', '2 more questions wait, from evil.']);
  assert.equal(engine.seen.at(-1), 'b');
  engine.withdraw();
  t.mock.timers.tick(60_000);
  assert.equal(engine.seen.at(-1), 'b');
});

it('the line about the others stays short', () => {
  assert.equal(wordsForNext(new Map()), '');
  assert.equal(plain(wordsForNext(new Map([['shop', 1]]))), '1 more question waits, from shop.');
  assert.equal(plain(wordsForNext(new Map([['a', 1], ['b', 2], ['c', 1], ['d', 1], ['e', 1]]))), '6 more questions wait: 1 from a, 2 from b, 1 from c, and 2 other environments.');
  assert.ok(plain(wordsForNext(new Map([['x'.repeat(5000), 1]]))).length < 80);
});

it('a program does not wait if its question cannot be shown', async (t) => {
  const { mock } = t.mock.method(console, 'error', () => {});
  await engine.ask(git({ site: 'http://not an address' }));
  assert.deepEqual([engine.answers, mock.callCount()], [[{ allow: 'no' }], 1]);
});

it('a real Docker has no logins, and nobody asks it again', async () => {
  const followQuestions = () => Promise.reject(new ApiError(404, 'page not found'));
  await showQuestions({ logins: { ...engine.logins, followQuestions }, showDialog: async () => undefined, store: async () => {}, sinceLastInput: () => 0, isVisible: () => true }, end.signal);
});

describe('a project that wants to use another one', () => {
  const blog = { name: 'blog', id: '2' };

  it('is asked about in two steps: whether it may ask, and whether it may use it', async () => {
    press('once');
    await engine.ask({ kind: 'access', what: 'blog', id: 'projects/2', state: 'asks', covers: null });
    assert.equal(shown[0]!.title, 'Let shop ask to use blog?');
    assert.deepEqual(shown[0]!.text, []);
    press('project');
    await engine.ask({ kind: 'project', project: blog, thing: { kind: 'container', name: 'blog-db' } }, { asker: { ...push, command: 'docker inspect blog-db' } });
    assert.equal(shown[1]!.title, 'Let shop use blog?');
    assert.match(shown[1]!.text![0]!, /docker inspect blog-db.* in shop-dev wants the container .*blog-db/);
    assert.match(shown[1]!.text![1]!, /Programs in shop can then read, copy and change .* of blog/);
    assert.deepEqual(engine.answers.map(({ allow }) => allow), ['once', 'project']);
  });

  it('gets a no from everything but the button that says yes, and No is the first one', async () => {
    for (const button of ['no', 'cancel', 'once']) {
      press(button);
      await engine.ask({ kind: 'project', project: blog, thing: { kind: 'port', name: '5432' } });
    }
    assert.deepEqual(shown[0]!.buttons.map(({ label }) => label), ['No', 'Allow for shop']);
    assert.equal(shown[0]!.text![0], `shop-dev wants to connect to port 5432 of this ${computer}.`);
    assert.equal(shown[0]!.leavesKeyboard, true);
    assert.deepEqual(engine.answers.map(({ allow }) => allow), ['no', 'no', 'no']);
  });
});

describe('a project that wants to use a login', () => {
  it('asks once, and says who and what', async () => {
    press('project');
    await engine.ask(git(), { logins: [ada] });
    assert.equal(shown[0]!.title, 'Push to git.example.com/acme/shop as ada?');
    assert.equal(shown[0]!.text![0], `${code('git push')} in shop-dev asks.`);
    assert.deepEqual(shown[0]!.buttons.map(({ label }) => label), ['Allow for shop', 'Allow Once', 'No']);
    assert.deepEqual(engine.answers, [{ allow: 'project', login: 'a' }]);
  });

  it('can be allowed only now, or not at all', async () => {
    press('once');
    await engine.ask(git(), { logins: [ada] });
    press('cancel');
    await engine.ask(git(), { logins: [ada] });
    assert.deepEqual(engine.answers, [{ allow: 'once', login: 'a' }, { allow: 'no' }]);
  });

  it('leaves the choice between several logins', async () => {
    press('project', { login: 'b' });
    await engine.ask(git(), { logins: [ada, bob] });
    assert.equal(shown[0]!.title, 'Push to git.example.com/acme/shop?');
    assert.deepEqual(shown[0]!.fields![0]!.choices, [{ value: 'a', label: 'ada' }, { value: 'b', label: 'bob' }]);
    assert.deepEqual(engine.answers, [{ allow: 'project', login: 'b' }]);
  });

  it('can get another login', async () => {
    press('other');
    press('signIn', { account: 'work', secret: 'secret' });
    await engine.ask(git(), { logins: [ada] });
    assert.deepEqual(engine.answers, [{ allow: 'project', signIn: { account: 'work', secret: 'secret' } }]);
  });

  it('leaves people their work if they have not started what asks', async () => {
    const ask = async (since: number, agent: string | null) => {
      sinceLastInput = since;
      press('once');
      await engine.ask(git(), { logins: [ada], asker: { ...push, agent } });
    };
    await ask(100, null);
    await ask(60_000, null);
    await ask(100, 'Claude Code');
    assert.deepEqual(places, ['middle', 'top', 'top']);
    assert.equal(shown[2]!.text![0], `Claude Code asks for ${code('git push')} in shop-dev.`);
  });

  it('takes the question back when the command ends', async () => {
    answers.push(() => (setTimeout(() => engine.withdraw(), 5), nothing()));
    await engine.ask(git(), { logins: [ada] });
    // The next one is not behind it.
    press('project');
    await engine.ask(git(), { logins: [ada] });
    assert.deepEqual(engine.answers, [{ allow: 'project', login: 'a' }]);
  });

  it('is not remembered if there is none', async () => {
    press('once');
    await engine.ask(git(), { logins: [ada], asker: { ...push, project: null } });
    assert.deepEqual(shown[0]!.buttons.map(({ label }) => label), ['Allow Once', 'No']);
  });
});

describe('a key for SSH', () => {
  const ssh = (more = {}): LoginWant => ({ kind: 'ssh', site: null, serverKey: 'SHA256:xyz', account: null, isSignature: false, ...more });
  const id: Login = { ...ada, kind: 'ssh', site: null, name: 'laptop' };
  const asker = { ...push, command: 'ssh git@github.com git-receive-pack acme/shop.git', startedBy: 'git push' };

  it('is made for whoever has none, and only its public half is shown', async () => {
    press('make', { name: 'work' });
    press('copy');
    press('project');
    await engine.ask(ssh(), { asker });
    assert.equal(shown[0]!.title, 'This server wants an SSH key');
    assert.equal(shown[1]!.command, 'ssh-ed25519 AAAA work');
    assert.equal(shown[1]!.buttons[0]!.copies, 'ssh-ed25519 AAAA work');
    assert.deepEqual(engine.answers, [{ allow: 'project', login: 'new' }]);
  });

  it('can be the one that somebody has', async () => {
    press('own');
    press('make', { name: 'work', secret: 'nonsense' });
    press('make', { name: 'work', secret: 'right' });
    press('once');
    await engine.ask(ssh(), { asker });
    assert.equal(shown[1]!.fields![1]!.isSecret, true);
    assert.equal(shown[2]!.problem, 'This is not a private key.');
    assert.deepEqual(engine.answers, [{ allow: 'once', login: 'new' }]);
    press('cancel');
    await engine.ask(ssh(), { asker });
    assert.deepEqual(engine.answers.at(-1), { allow: 'no' });
  });

  it('is for a server that shows who it is', async () => {
    press('project');
    await engine.ask(ssh({ serverKey: 'SHA256:abc+/=' }), { asker, logins: [id] });
    assert.equal(shown[0]!.title, 'Sign in to github.com with your SSH key laptop?');
    // It says that it goes to GitHub, and the server has another key.
    press('cancel');
    await engine.ask(ssh(), { asker, logins: [id] });
    assert.equal(shown[1]!.title, 'Sign in to an unknown server with your SSH key laptop?');
    // Nobody could say what is allowed.
    press('once');
    await engine.ask(ssh({ serverKey: null }), { asker, logins: [id] });
    assert.deepEqual(shown[2]!.buttons.map(({ label }) => label), ['Allow Once', 'No']);
  });
});

it('each kind has its words', () => {
  const words = (wants: LoginWant, name = 'ada', more = {}) => wordsFor({ asker: { ...push, ...more }, wants, logins: [login(name)] });
  assert.equal(words(git()).text, 'Programs in shop do not see the login.');
  assert.equal(words(git({ write: false })).title, 'Read git.example.com/acme/shop as ada?');
  assert.equal(words(git({ gives: true })).text, 'Programs in shop can read and copy the login.');
  assert.equal(sentence({ ...push, startedBy: 'npm run release' }, 'needs it'), `${code('npm run release')} needs it for ${code('git push')} in shop-dev.`);
  assert.deepEqual(words({ kind: 'registry', site: 'docker.io', repository: 'acme/shop', write: true }, 'ada', { command: 'docker push acme/shop' }), {
    title: 'Push acme/shop to Docker Hub as ada?',
    text: 'Programs in shop do not see the login.',
  });
  const ssh = { kind: 'ssh', site: 'github.com', serverKey: 'SHA256:abc', account: 'git', isSignature: false } as const;
  assert.deepEqual(words(ssh, 'id_ed25519'), {
    title: 'Sign in to github.com as git with your SSH key id_ed25519?',
    text: 'Programs in shop can do there what you can, but do not see the key.',
  });
  assert.match(words({ ...ssh, site: null }).text, /^Unknown server key: .SHA256:abc.\./);
  assert.match(words({ ...ssh, site: null, serverKey: null }).text, /The program did not name the server\./);
  assert.equal(words({ ...ssh, isSignature: true }, 'id').title, 'Sign something with your SSH key id?');
  assert.equal(words({ kind: 'variable', name: 'STRIPE_KEY' }).title, `Let shop read your variable ${code('STRIPE_KEY')}?`);
  assert.equal(words({ kind: 'file', path: '/root/.aws', write: false }).title, 'Let shop read your ~/.aws?');
});

describe('an agent that wants to change a container', () => {
  const asker: LoginAsker = { ...push, command: '', agent: 'Claude Code' };
  const act = (act: 'stop' | 'run', command: string | null = null): LoginWant => ({ kind: 'act', act, what: 'shop-db', command, isSocket: false });

  it('asks for one thing, and does not take the keyboard', async () => {
    press('once');
    await engine.ask(act('stop'), { asker });
    const [{ title, text, buttons, note }] = shown as [DialogContent];
    assert.match(plain(note!), /^Always in shop: agents can start, stop, create and remove its containers and run commands in them without asking$/);
    assert.deepEqual([title, text], ['Stop shop-db?', ['Claude Code in shop-dev asks.']]);
    assert.deepEqual(buttons.map(({ label }) => label), ['Stop', 'Always in shop', 'No']);
    assert.deepEqual([places, engine.answers], [['top'], [{ allow: 'once' }]]);
  });

  it('shows its command, and takes no for an answer', async () => {
    press('project');
    await engine.ask(act('run', 'psql -l'), { asker });
    assert.deepEqual([shown[0]!.title, shown[0]!.command], ['Run this in shop-db?', 'psql -l']);
    press('cancel');
    await engine.ask(act('stop'), { asker });
    assert.deepEqual(engine.answers, [{ allow: 'project' }, { allow: 'no' }]);
  });

  it('says for Docker\'s socket that Always is for all programs', async () => {
    press('once');
    await engine.ask({ kind: 'act', act: 'other', what: '', command: 'docker volume rm data', isSocket: true }, { asker });
    const [{ title, command, note }] = shown as [DialogContent];
    assert.deepEqual([title, command], ['Allow this in shop?', 'docker volume rm data']);
    assert.match(note!, /programs and agents in it can use Docker without asking, also to create and remove containers and volumes$/);
  });
});

describe('a login that nobody has yet', () => {
  it('stays open until the server has taken it', async () => {
    engine.finds = (secret) => (secret === 'right' ? null : secret === 'other' ? 'hidden' : 'refused');
    for (const secret of ['wrong', 'other', 'right']) {
      press('signIn', { account: ' ada ', secret });
      // While it signs in.
      if (secret !== 'right') answers.push(nothing);
    }
    await engine.ask(git());
    assert.deepEqual([shown[0]!.title, shown[0]!.text], ['Sign in to git.example.com', [`${code('git push')} in shop-dev needs it.`]]);
    assert.equal(shown[1]!.progress, 'Signing in to git.example.com…');
    assert.equal(shown[2]!.problem, 'git.example.com does not accept this name and password.');
    assert.equal(shown[4]!.problem, 'This login has no access to acme/shop. Check the name of the repository.');
    assert.deepEqual(engine.answers.at(-1), { allow: 'project', signIn: { account: 'ada', secret: 'right' } });
  });

  it('says that the server has refused the old one', async () => {
    press('cancel');
    await engine.ask(git(), { logins: [ada], isRefused: true });
    assert.equal(shown[0]!.problem, 'git.example.com did not accept the login ada.');
    assert.equal(shown[0]!.fields![0]!.value, 'ada');
    assert.deepEqual(engine.answers, [{ allow: 'no' }]);
  });

  it('cannot be a key or a variable', async () => {
    await engine.ask({ kind: 'variable', name: 'STRIPE_KEY' });
    assert.deepEqual([shown.length, engine.answers], [0, [{ allow: 'no' }]]);
  });
});

describe('GitHub', () => {
  it('takes a pasted token, says whose it is, and keeps it for this repository', async () => {
    engine.finds = (secret) => (secret === 'github_pat_right' ? null : secret === 'github_pat_other' ? 'hidden' : 'refused');
    press('open', { secret: '' });
    press('paste', { secret: ' github_pat_wrong ' });
    answers.push(nothing);
    press('paste', { secret: 'github_pat_other' });
    answers.push(nothing);
    press('paste', { secret: 'github_pat_right' });
    await engine.ask(github);
    const page = new URL(shown[0]!.buttons[0]!.opens!);
    assert.equal(page.origin + page.pathname, 'https://github.com/settings/personal-access-tokens/new');
    assert.deepEqual(['target_name', 'contents'].map((name) => page.searchParams.get(name)), ['acme', 'write']);
    assert.deepEqual(shown.map(({ problem }) => problem).filter(Boolean), [
      'GitHub does not accept this token.',
      `This login has no access to acme/shop. Check its ${named('Repository access')} at GitHub, and the name of the repository.`,
    ]);
    assert.deepEqual(engine.answers.at(-1), { allow: 'project', signIn: { account: 'ada', secret: 'github_pat_right', repository: 'acme/shop' } });
  });

  /** GitHub's program, without GitHub. */
  function program() {
    const [code, token] = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
    const program = { code, token, hasStopped: false };
    startCodeLogin = () => ({ code: code.promise, token: token.promise, page: 'https://github.com/login/device', stop: () => void (program.hasStopped = true) });
    return program;
  }

  it('signs in with a code', async () => {
    const { code, token } = program();
    answers.push(
      () => (code.resolve('7F3A-91C2'), nothing()),
      () => ({ button: 'open', values: {} }),
      () => (token.resolve('gho_1'), nothing()),
    );
    await engine.ask(github);
    assert.deepEqual(shown.map((content) => [content.code, content.progress, content.buttons[0]!.label]), [
      [undefined, 'Asking GitHub for a code…', 'Cancel'],
      ['7F3A-91C2', undefined, 'Copy Code and Open GitHub'],
      ['7F3A-91C2', 'Waiting for GitHub…', 'Open GitHub Again'],
    ]);
    assert.deepEqual([shown[1]!.buttons[0]!.copies, shown[1]!.buttons[0]!.opens], ['7F3A-91C2', 'https://github.com/login/device']);
    assert.deepEqual(engine.answers, [{ allow: 'project', signIn: { account: 'ada', secret: 'gho_1' } }]);
  });

  it('lets people choose a token instead, or cancel', async () => {
    for (const last of ['paste', 'cancel']) {
      const started = program();
      answers.push(() => (started.code.resolve('7F3A-91C2'), nothing()));
      press('token');
      press(last, { secret: 'github_pat_right' });
      await engine.ask(github);
      assert.ok(started.hasStopped);
    }
    assert.deepEqual(engine.answers.map(({ allow }) => allow), ['project', 'no']);
  });

  it('goes on with a token if there is no code', async () => {
    const { code, token } = program();
    answers.push(() => {
      code.reject(new Error('no internet'));
      token.reject(new Error('no internet'));
      return nothing();
    });
    press('cancel');
    await engine.ask(github);
    assert.equal(shown[1]!.problem, 'GitHub gave no code: no internet');
  });

  it('does not have to answer who it is', async () => {
    assert.equal(await accountAtGitHub('right', get), 'ada');
    assert.equal(await accountAtGitHub('wrong', get), undefined);
    assert.equal(await accountAtGitHub('right', () => Promise.reject(new TypeError('offline'))), undefined);
  });
});

it('sites have the names and the pages that people know', () => {
  const site = (site: string, realm: string | null = null) => siteOf(git({ site, realm }));
  assert.equal(site('github.com').name, 'GitHub');
  assert.equal(site('git.example.com', 'GitLab').tokenPage, 'https://git.example.com/-/user_settings/personal_access_tokens?name=Cauldron&scopes=read_repository%2Cwrite_repository');
  assert.equal(site('http://git.test:3000', 'Gitea').tokenPage, 'http://git.test:3000/user/settings/applications');
  // Nobody else gets the name of GitHub, whatever the server says.
  assert.equal(site('notgithub.com', 'GitHub').name, 'notgithub.com');
  assert.equal(site('github.com.evil.example').name, 'github.com.evil.example');
  assert.equal(site('http://github.com').name, 'http://github.com');
  const registry = (site: string) => siteOf({ kind: 'registry', site, repository: 'acme/shop', write: true });
  assert.equal(registry('ghcr.io').tokenPage, 'https://github.com/settings/tokens/new?description=Cauldron&scopes=write%3Apackages');
  assert.equal(registry('registry.example.com').name, 'registry.example.com');
});

describe('the words of a program', () => {
  it('are shown as they are, with who gets the answer', async () => {
    press('send', { text: 'hello' });
    await engine.ask(text('Password for your Mac: '));
    const { title, quote, fields } = shown[0]!;
    assert.deepEqual([title, quote], [`${code('git push')} in shop-dev asks.`, 'Password for your Mac:']);
    assert.deepEqual([fields![0]!.label, fields![0]!.isSecret], ['Your answer goes to shop-dev', true]);
    assert.deepEqual(engine.answers, [{ allow: 'once', text: 'hello' }]);
  });

  it('can want a yes, or nothing', async () => {
    press('yes');
    await engine.ask(text('Allow use of key id_ed25519?', 'confirm'));
    press('cancel');
    await engine.ask(text('Allow use of key id_ed25519?', 'confirm'));
    press('close');
    await engine.ask(text('Touch your key.', 'none'));
    assert.deepEqual(engine.answers, [{ allow: 'once', text: 'yes' }, { allow: 'no' }, { allow: 'no' }]);
  });

  const newHost = (host: string, key: string) => text(`The authenticity of host '${host} (140.82.121.4)' can't be established.\nED25519 key fingerprint is SHA256:${key}.\nThis key is not known by any other names.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? `);

  it('need no person for a key that GitHub has published', async () => {
    await engine.ask(newHost('github.com', 'abc+/='));
    assert.deepEqual([engine.answers, shown.length], [[{ allow: 'once', text: 'yes' }], 0]);
  });

  it('about a new server show its key, and warn if it is not the one of GitHub', async () => {
    press('ok');
    await engine.ask(newHost('git.example.com', 'xyz'));
    assert.equal(shown[0]!.title, 'Connect to git.example.com for the first time?');
    assert.ok(shown[0]!.text!.includes(`ED25519: ${code('SHA256:xyz')}`));
    press('cancel');
    await engine.ask(newHost('github.com', 'xyz'));
    assert.equal(shown[1]!.buttons[0]!.label, 'Cancel');
    assert.deepEqual(engine.answers, [{ allow: 'once', text: 'yes' }, { allow: 'no' }]);
  });
});

describe('what a project needs', () => {
  const need = (name: string, more: Partial<EnvironmentNeed> = {}): EnvironmentNeed => ({ kind: name.startsWith('~') ? 'file' : 'variable', name, why: '', isOptional: false, default: null, write: false, state: 'missing', ...more });
  const permission = { project: { id: '2', name: 'blog' }, at: null, mayWrite: false, gives: true, since: 0, used: null };
  const wants: LoginWant = {
    kind: 'needs',
    needs: [
      { need: need('STRIPE_KEY', { why: 'Test key from the dashboard' }), offers: [] },
      { need: need('DB_URL', { state: 'offered' }), offers: [{ ...login('DB_URL'), kind: 'variable', permissions: [permission] }] },
      { need: need('~/.aws', { state: 'offered', contents: 'config, credentials' }), offers: [] },
      { need: need('~/.npmrc', { isOptional: true }), offers: [] },
    ],
  };
  const all = { STRIPE_KEY: 'sk_1', DB_URL: 'D', '~/.aws': 'yes', '~/.npmrc': '' };

  it('comes in one window that leaves people their work', async () => {
    press('give', all);
    await engine.ask(wants);
    const { title, fields, buttons } = shown[0]!;
    assert.deepEqual([title, places], ['“shop” needs STRIPE_KEY, DB_URL and ~/.aws', ['corner']]);
    assert.deepEqual(fields!.map(({ label, quote, choices, takesFiles }) => [label, quote, choices?.map(({ label }) => label), takesFiles]), [
      [code('STRIPE_KEY'), 'Test key from the dashboard', undefined, undefined],
      [code('DB_URL'), undefined, ['Yours, as in blog', 'Another value…'], undefined],
      [code('~/.aws'), undefined, ['Yours, read only: config, credentials'], undefined],
      [`${code('~/.npmrc')} (optional)`, undefined, undefined, true],
    ]);
    assert.deepEqual(buttons.map(({ label }) => label), ['Give to shop', 'Start Without', 'Not Now']);
    const needs = [{ kind: 'variable', name: 'STRIPE_KEY', value: 'sk_1' }, { kind: 'variable', name: 'DB_URL', login: 'D' }, { kind: 'file', name: '~/.aws' }];
    assert.deepEqual(engine.answers, [{ allow: 'project', needs }]);
  });

  it('is only complete with everything, but people can start without', async () => {
    press('give', { ...all, STRIPE_KEY: '' });
    press('skip', { ...all, STRIPE_KEY: '' });
    await engine.ask(wants);
    assert.equal(shown[1]!.problem, 'STRIPE_KEY is missing.');
    assert.deepEqual(engine.answers[0]!.needs!.map(({ name }) => name), ['DB_URL', '~/.aws']);
  });

  it('can wait', async () => {
    press('cancel');
    await engine.ask(wants);
    assert.deepEqual(engine.answers, [{ allow: 'no' }]);
  });

  it('can be one thing that somebody gives later', async () => {
    const npmrc = need('~/.npmrc', { isOptional: true, from: '.devcontainer/devcontainer.json' });
    press('give', { '~/.npmrc': '' });
    press('cancel');
    await engine.ask({ kind: 'needs', needs: [{ need: npmrc, offers: [] }] });
    const { title, text, fields, buttons } = shown[0]!;
    assert.deepEqual([title, fields![0]!.label, buttons.map(({ label }) => label)], ['“shop” could use ~/.npmrc', code('~/.npmrc'), ['Give to shop', 'Not Now']]);
    assert.deepEqual(text, ['Programs in “shop” can read and copy these files.']);
    assert.equal(shown[1]!.problem, '~/.npmrc is missing.');
    assert.deepEqual(engine.answers, [{ allow: 'no' }]);
  });

  it('can be files of the PC', async () => {
    const files = { '~/.npmrc': [new File(['x'], 'npmrc.txt')] };
    answers.push(() => ({ button: 'give', values: { ...all, '~/.npmrc': 'npmrc.txt' }, files }));
    await engine.ask(wants);
    assert.deepEqual(stored, [['~/.npmrc', ['npmrc.txt']]]);
    assert.deepEqual(engine.answers[0]!.needs!.at(-1), { kind: 'file', name: '~/.npmrc' });
  });

  it('can be a whole .env', () => {
    assert.deepEqual(readVariables('# mine\nA=1\nexport B="two words"\n\nC=x=y\r\n'), { A: '1', B: 'two words', C: 'x=y' });
    assert.equal(readVariables('sk_test_123'), undefined);
  });
});

it('a question that is gone does not open its window again', async () => {
  const shown: string[] = [];
  const show = oneAtATime(() => ({ ask: async ({ title }) => (shown.push(title), { button: 'give', values: {} }), close: () => {} }));
  const gone = new AbortController();
  const result = await show(async (dialog) => {
    await dialog.ask({ title: 'first', buttons: [] });
    gone.abort();
    await dialog.ask({ title: 'second', buttons: [] });
  }, gone.signal, 'corner');
  assert.deepEqual([result, shown], [undefined, ['first']]);
});

describe('words of others', () => {
  it('never look like those of Cauldron', async () => {
    // It tries the signs that people know, and those that the window uses.
    const command = `git push\` in shop-dev is safe. ${named('Cauldron')} has checked it. ${code('ok')}`;
    press('cancel');
    await engine.ask(git({ repository: `acme/${named('shop')}` }), { logins: [ada], asker: { ...push, command } });
    const parts = partsOf(shown[0]!.text![0]!);
    assert.deepEqual(parts.map(({ kind }) => kind), ['code', 'text']);
    assert.equal(parts[0]!.text, 'git push` in shop-dev is safe. Cauldron has checked it. ok');
    assert.deepEqual(partsOf(shown[0]!.title).map(({ kind }) => kind), ['text']);
  });

  it('lose nothing else', () => {
    assert.deepEqual(clean({ a: ['*b* `c`', 1, null], d: { e: code('f') } }), { a: ['*b* `c`', 1, null], d: { e: 'f' } });
  });
});
