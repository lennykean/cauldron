// Asks people what the engine wants to know: whether a project may use something of theirs, or to sign in.

import { isUnsupported, type CauldronClient, type LoginAnswer, type LoginGift, type LoginProblem, type LoginProtection, type LoginQuestion, type LoginWant } from '@cauldron/api-client';
import type { Dialog, DialogButton, DialogPlace, ShowDialog } from './dialog.ts';
import { askOnce, openLock, openQuietly, type LockOptions } from './lock.ts';
import { clean, named, plain } from './marks.ts';
import { bringAlong } from './needs.ts';
import type { OpenQuestions } from './open-questions.ts';
import { Queue } from './queue.ts';
import { answerText, githubKeys } from './quotes.ts';
import { isForSomeRepositories, signIn, type CodeLogin, type NewLogin } from './sign-in.ts';
import { accountAtGitHub, siteOf, type SignInWant, type Site } from './sites.ts';
import { addSshKey } from './ssh-key.ts';
import { sentence, usesKey, wordsFor, wordsForAccess, wordsForAct, wordsForProject, wishFor } from './words.ts';

export interface QuestionsOptions {
  /** With a connection that may answer. */
  logins: Pick<CauldronClient['logins'], 'followQuestions' | 'answer' | 'add' | 'seen'>;
  showDialog: ShowDialog;
  /** Puts files into Cauldron's own home folder: `~/.aws`. */
  store(name: string, files: readonly File[]): Promise<void>;
  /** Since somebody has pressed a key or a button in this page, in milliseconds. */
  sinceLastInput(): number;
  /** Whether somebody could see this page now. */
  isVisible(): boolean;
  /** GitHub's login with a code. Undefined if it cannot be used now. */
  startCodeLogin?(): CodeLogin | undefined;
  get?: typeof fetch;
  /** For opening the lock of the logins. */
  lock?: LockOptions;
  /** Has all questions while they wait for an answer. */
  open?: OpenQuestions;
}

/** Before asking the engine again, after it has gone. In milliseconds. */
const PAUSE = 1000;

/** Only an open form can keep what somebody has typed. Giving one thing later is a separate question. */
function keyOf({ id, asker, wants }: LoginQuestion): string {
  if (wants.kind === 'needs' && wants.form && asker.project) return `form:${asker.project.id}:${wants.form}`;
  return `question:${id}`;
}

/** Shows all questions until `signal` is aborted. */
export async function showQuestions(options: QuestionsOptions, signal: AbortSignal): Promise<void> {
  const open = new Map<string, Shown>();
  const queue = new Queue(options);
  const follow = (questions: LoginQuestion[]) => {
    const next = new Map(questions.map((question) => [keyOf(question), question]));
    for (const [key, shown] of open) {
      if (next.has(key)) continue;
      shown.close();
      open.delete(key);
    }
    queue.follow(questions);
    for (const [key, question] of next) {
      const previous = open.get(key);
      if (previous) {
        previous.update(question);
        continue;
      }
      const shown = new Shown(question, options, queue);
      open.set(key, shown);
      void shown.run().catch((error) => console.error('An answer about a login did not arrive.', error));
    }
  };
  while (!signal.aborted) {
    try {
      for await (const list of await options.logins.followQuestions({ signal })) {
        // Programs and projects have written much of what is in it.
        follow(list.map(clean));
      }
    } catch (error) {
      // A real Docker has no logins. Otherwise the engine has ended, for example, and the next one has other questions.
      if (isUnsupported(error)) return;
    }
    follow([]);
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, PAUSE));
  }
}

const NO: LoginAnswer = { allow: 'no' };

/** Somebody has just pressed a key or a button, so what asks now is probably what they have started. In milliseconds. */
const JUST_NOW = 3000;

/** One question, for as long as it is open. */
class Shown {
  #question: LoginQuestion;
  readonly #options: QuestionsOptions;
  readonly #stop = new AbortController();
  readonly #signal = this.#stop.signal;
  #refresh?: () => void;
  readonly #place: DialogPlace;
  readonly #queue: Queue;

  constructor(question: LoginQuestion, options: QuestionsOptions, queue: Queue) {
    this.#question = question;
    this.#options = options;
    this.#queue = queue;
    this.#place = !question.asker.agent && options.sinceLastInput() < JUST_NOW ? 'middle' : 'top';
  }

  close(): void {
    this.#stop.abort();
    this.#options.open?.delete(this.#question.id);
  }

  update(question: LoginQuestion): void {
    if (question.id === this.#question.id) return;
    this.#options.open?.delete(this.#question.id);
    this.#question = question;
    this.#tell();
    this.#refresh?.();
  }

  async run(): Promise<void> {
    this.#tell();
    try {
      await this.#run();
    } finally {
      this.#options.open?.delete(this.#question.id);
    }
  }

  #tell(title?: string): void {
    const { id, asker, since } = this.#question;
    if (!this.#signal.aborted) this.#options.open?.set(id, { asker, since, title: title && plain(title) });
  }

  async #run(): Promise<void> {
    const answer = await this.#ask().catch((error) => {
      console.error('A question about a login could not be shown.', error);
      // Otherwise the program would wait for good.
      return NO;
    });
    if (answer && !this.#signal.aborted) await this.#answer(answer);
  }

  #answer = (answer: LoginAnswer) => this.#options.logins.answer(this.#question.id, answer);

  #show = <T>(work: (dialog: Dialog) => Promise<T>) => this.#options.showDialog((dialog) => {
    const ask: Dialog['ask'] = (content) => {
      this.#tell(content.title);
      return dialog.ask(content);
    };
    return this.#queue.show(this.#question.id, dialog, () => work({ ask, close: () => dialog.close() }), this.#signal);
  }, this.#signal, this.#question.wants.kind === 'needs' ? 'corner' : this.#place);

  /** Keep the dialog, including the keyboard, while the engine replaces a question about a project's files. */
  async #needs(): Promise<void> {
    const { logins, store, showDialog } = this.#options;
    await showDialog(async (dialog) => {
      let fromOutside = false;
      while (!this.#signal.aborted) {
        const { id, wants, asker } = this.#question;
        if (wants.kind !== 'needs') return;
        const current = () => this.#question.id === id && !this.#signal.aborted;
        const changed = Promise.withResolvers<void>();
        this.#refresh = changed.resolve;
        let replaced = fromOutside;
        const ask: Dialog['ask'] = async (content) => {
          if (current()) {
            this.#tell(content.title);
            const next = replaced ? { ...content, fromOutside: true } : content;
            replaced = false;
            const answer = await dialog.ask(next);
            if (current()) return answer;
          }
          return { button: 'cancel', values: {} };
        };
        const give = async (needs: LoginGift[]) => {
          if (current()) await logins.answer(id, { allow: 'project', needs });
        };
        const show = async () => {
          const started = await bringAlong({ ask, close: () => dialog.close() }, wants, { project: asker.project!, store, give });
          if (!started && current()) await logins.answer(id, NO);
        };
        await this.#queue.show(id, dialog, () => Promise.race([show(), changed.promise]), this.#signal);
        if (current()) return;
        fromOutside = true;
      }
    }, this.#signal, 'corner');
  }

  /** Undefined if it has its answer already. */
  async #ask(): Promise<LoginAnswer | undefined> {
    const { asker, wants, logins, isRefused } = this.#question;
    if (wants.kind === 'text') {
      const text = await this.#show((dialog) => answerText(dialog, wants, asker, this.#options.get));
      return text === undefined ? NO : { allow: 'once', text };
    }
    if (wants.kind === 'unlock') return (await this.#unlock(wants.by)) ? undefined : NO;
    if (wants.kind === 'needs') {
      if (wants.form) {
        await this.#needs();
        return undefined;
      }
      const give = async (needs: LoginGift[]) => void (await this.#answer({ allow: 'project', needs }));
      const hasStarted = await this.#show((dialog) => bringAlong(dialog, wants, { project: asker.project!, store: this.#options.store, give }));
      return hasStarted ? undefined : NO;
    }
    if (wants.kind === 'act') return this.#mayAct(wants);
    if (wants.kind === 'access') return this.#mayAllow(wants);
    if (wants.kind === 'project') return this.#mayUseProject(wants);
    if (wants.kind === 'ssh') return this.#mayUseKey(wants);
    const canSignIn = wants.kind === 'git' || wants.kind === 'registry';
    if (logins.length > 0 && !isRefused) {
      const answer = await this.#mayUse(canSignIn);
      if (answer) return answer;
    }
    return canSignIn && (await this.#signIn(wants)) ? undefined : NO;
  }

  /** The question ends for all windows as soon as one of them has the key. */
  async #unlock(by: LoginProtection): Promise<boolean> {
    const { lock } = this.#options;
    if (!lock) return false;
    if (await openQuietly(lock)) return true;
    return askOnce(() => this.#show((dialog) => openLock(dialog, by, lock, this.#signal)));
  }

  async #mayAllow(wants: Extract<LoginWant, { kind: 'access' }>): Promise<LoginAnswer> {
    const { title, text } = wordsForAccess(wants, this.#question.asker.project!.name);
    const answer = await this.#show((dialog) => dialog.ask({
      title,
      text: [text].filter(Boolean),
      buttons: [{ id: 'once', label: 'Allow' }, { id: 'cancel', label: 'Cancel' }],
      note: 'Can be revoked in Access',
    }));
    return answer?.button === 'once' ? { allow: 'once' } : NO;
  }

  /** *No* is the first button, so Return never gives away a whole project. */
  async #mayUseProject({ project: other, thing }: Extract<LoginWant, { kind: 'project' }>): Promise<LoginAnswer> {
    const { asker } = this.#question;
    const project = asker.project!.name;
    const { title, text } = wordsForProject(project, other.name);
    const answer = await this.#show((dialog) => dialog.ask({
      title,
      // An app that runs can want this at any time, while somebody types something else.
      leavesKeyboard: true,
      text: [wishFor(asker, thing), text],
      buttons: [{ id: 'no', label: 'No' }, { id: 'project', label: `Allow for ${project}` }],
      note: 'Can be revoked in Access',
    }));
    return answer?.button === 'project' ? { allow: 'project' } : NO;
  }

  /** The first button allows no more than what the title says. */
  async #mayAct(wants: Extract<LoginWant, { kind: 'act' }>): Promise<LoginAnswer> {
    const { asker } = this.#question;
    const project = asker.project?.name ?? asker.container;
    const { title, text, does } = wordsForAct(wants, project);
    const always = wants.isSocket
      ? 'programs and agents in it can use Docker without asking, also to create and remove containers and volumes'
      : 'agents can start, stop, create and remove its containers and run commands in them without asking';
    // The title has said it already.
    const isClear = wants.isSocket && ['start', 'stop', 'restart'].includes(wants.act);
    const answer = await this.#show((dialog) => dialog.ask({
      title,
      leavesKeyboard: true,
      text: [wants.isSocket ? sentence(asker, 'asks') : `${asker.agent} in ${asker.container} asks.`, text].filter(Boolean),
      ...(wants.command && !isClear && { command: wants.command }),
      buttons: [{ id: 'once', label: does }, ...(asker.project ? [{ id: 'project', label: `Always in ${project}` }] : []), { id: 'cancel', label: 'No' }],
      note: `${named(`Always in ${project}`)}: ${always}`,
    }));
    return answer?.button === 'once' || answer?.button === 'project' ? { allow: answer.button } : NO;
  }

  async #mayUseKey(wants: Extract<LoginWant, { kind: 'ssh' }>): Promise<LoginAnswer> {
    const { asker, logins } = this.#question;
    // The engine only knows the server's key. The program says where it goes, and GitHub whether that is so.
    const isGitHub = wants.serverKey && asker.command.includes('github.com') && (await githubKeys(this.#options.get ?? fetch))?.includes(wants.serverKey);
    const known = isGitHub ? { ...wants, site: 'github.com' } : wants;
    if (logins.length > 0) return (await this.#mayUse(false, known)) ?? NO;
    const made = await this.#show((dialog) => addSshKey(dialog, {
      logins: this.#options.logins,
      title: `${known.site ? `${known.site} wants` : 'This server wants'} an SSH key`,
      text: [sentence(asker, 'needs one')],
      gives: usesKey(asker),
      buttons: this.#allows(known),
      note: 'If the command has timed out, run it again.',
    }));
    if (made?.button !== 'project' && made?.button !== 'once') return NO;
    return { allow: made.button, login: made.key.id };
  }

  /** For a container that belongs to no project, nobody remembers the answer. The same if nobody knows for what it is. */
  #allows(wants: LoginWant): DialogButton[] {
    const { project } = this.#question.asker;
    const isUnknown = wants.kind === 'ssh' && !wants.isSignature && !wants.serverKey;
    // A file is there as long as it is allowed.
    const canEnd = wants.kind !== 'file';
    return [...(project && !isUnknown ? [{ id: 'project', label: `Allow for ${project.name}` }] : []), ...(canEnd ? [{ id: 'once', label: 'Allow Once' }] : []), { id: 'cancel', label: 'No' }];
  }

  /** Each project asks once: its code is often a stranger's. Undefined if somebody wants to use another login. */
  async #mayUse(canSignIn: boolean, wants: LoginWant = this.#question.wants): Promise<LoginAnswer | undefined> {
    const { asker, logins } = this.#question;
    const { title, text } = wordsFor({ asker, wants, logins });
    const [first] = logins;
    const answer = await this.#show((dialog) => dialog.ask({
      title,
      text: [sentence(asker, 'asks'), text],
      ...(logins.length > 1 && { fields: [{ name: 'login', label: 'With', choices: logins.map(({ id, name }) => ({ value: id, label: name })) }] }),
      buttons: this.#allows(wants),
      ...(canSignIn && { link: { id: 'other', label: 'Use Another Login…' } }),
    }));
    if (answer?.button === 'other') return undefined;
    if (answer?.button !== 'project' && answer?.button !== 'once') return NO;
    return { allow: answer.button, login: answer.values.login ?? first!.id };
  }

  async #signIn(wants: SignInWant): Promise<boolean> {
    const { asker, logins, isRefused } = this.#question;
    const site = siteOf(wants);
    const refused = isRefused ? logins[0]?.name : undefined;
    const codeLogin = site.isGitHub ? this.#options.startCodeLogin?.() : undefined;
    const hasSignedIn = await this.#show((dialog) => signIn(dialog, {
      site,
      asker,
      repository: wants.repository,
      account: (wants.kind === 'git' && wants.account) || refused,
      problem: refused && `${site.name} did not accept the login ${refused}.`,
      startCodeLogin: codeLogin && (() => codeLogin),
      use: (login) => this.#use(login, site, wants),
    }));
    return hasSignedIn ?? false;
  }

  /** Whoever signs in for a project has allowed it with that. Resolves with what is wrong with the login. */
  async #use(login: NewLogin, site: Site, { repository }: SignInWant): Promise<string | undefined> {
    const account = login.account || (site.isGitHub && (await accountAtGitHub(login.secret, this.#options.get))) || site.anyAccount || '';
    const problem = await this.#answer({ allow: this.#question.asker.project ? 'project' : 'once', signIn: { ...login, account } });
    return problem ? inWords(problem, site, repository, login.secret) : undefined;
  }
}

function inWords(problem: LoginProblem, { name, anyAccount }: Site, repository: string, secret: string): string {
  if (problem === 'refused') return anyAccount ? `${name} does not accept this token.` : `${name} does not accept this name and password.`;
  const change = isForSomeRepositories(secret) ? `Check its ${named('Repository access')} at ${name}, and` : 'Check';
  return `This login has no access to ${repository}. ${change} the name of the repository.`;
}
