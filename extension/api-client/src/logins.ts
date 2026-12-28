import { path, type Abortable, type Api } from './api.ts';
import type { Login, LoginAnswer, LoginProblem, LoginProject, LoginProtection, LoginQuestion, Logins, NewLogin } from './login-types.ts';
import { jsonLines } from './streams.ts';

export interface AllowOptions extends Abortable {
  at?: string;
  mayWrite?: boolean;
  gives?: boolean;
}

/** Logins and secrets. docs/logins.md says who may use what. */
export class LoginStore {
  readonly #api: Api;

  constructor(api: Api) {
    this.#api = api;
  }

  list(options: Abortable = {}): Promise<Logins> {
    return this.#api.json('GET', '/logins', options);
  }

  /** The complete list now, and again after each change. */
  async follow({ signal }: Abortable = {}): Promise<ReadableStream<Logins>> {
    const { body } = await this.#api.send('GET', '/logins', { query: { stream: true }, signal });
    return jsonLines(body);
  }

  add(login: NewLogin, options: Abortable = {}): Promise<Login> {
    return this.#api.json('POST', '/logins', { body: login, ...options });
  }

  /** Reads the text of a `.env` file, and adds its variables with their secrets. */
  addVariables(text: string, options: Abortable = {}): Promise<Login[]> {
    return this.#api.json('POST', '/logins/variables', { body: { text }, ...options });
  }

  /** Takes it away from all projects, too. */
  remove(id: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('DELETE', path`/logins/${id}`, options);
  }

  /** The words are those of `LoginPermission`. Only a connection that may answer can do this. */
  allow(id: string, project: LoginProject, { signal, ...what }: AllowOptions = {}): Promise<void> {
    return this.#api.done('POST', path`/logins/${id}/allow`, { body: { project: project.id, ...what }, signal });
  }

  /** Without `at`, the project may not use it anywhere any more. What a program has got already, it keeps. */
  forbid(id: string, project: LoginProject, { at, signal }: { at?: string } & Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/logins/${id}/forbid`, { body: { project: project.id, at }, signal });
  }

  /**
   * The open questions now, and again after each change. While somebody reads this, programs ask and wait. Without a
   * reader, they get their error at once. Only a connection that may answer can read it.
   */
  async followQuestions({ signal }: Abortable = {}): Promise<ReadableStream<LoginQuestion[]>> {
    const { body } = await this.#api.send('GET', '/logins/questions', { query: { stream: true }, signal });
    return jsonLines(body);
  }

  /**
   * Opens the lock with a key of 32 bytes in base64. Rejects with the status 403 if it is another one. Like the next two,
   * this needs a connection that may answer.
   */
  unlock(key: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', '/logins/unlock', { body: { key }, ...options });
  }

  /** From now on, this key opens the logins, variables and files. With null, they have no lock. */
  protect(protection: LoginProtection | null, key?: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('PUT', '/logins/protection', { body: { protection, key }, ...options });
  }

  /** The key is gone. Deletes all logins, variables and files of the person. */
  startAgain(options: Abortable = {}): Promise<void> {
    return this.#api.done('DELETE', '/logins/protection', options);
  }

  /**
   * Before a program such as `claude` starts in a container. Resolves when it can find its login there, or when it has to
   * sign in. Somebody may have to answer a question for that.
   */
  prepareProgram(program: string, container: string, options: Abortable = {}): Promise<unknown> {
    return this.#api.json('POST', path`/logins/programs/${program}`, { body: { container }, ...options });
  }

  /** Somebody has said no to this project three times, and now it may ask again. */
  askAgain(project: LoginProject, options: Abortable = {}): Promise<void> {
    return this.#api.done('DELETE', path`/logins/refusals/${project.id}`, options);
  }

  /**
   * Somebody can see this question now. Only that time counts for the ten minutes that they have, so say it every ten
   * seconds.
   */
  seen(id: string, options: Abortable = {}): Promise<void> {
    return this.#api.done('POST', path`/logins/questions/${id}/seen`, options);
  }

  /** Returns why a new login does not work. The question is still open then. */
  async answer(id: string, answer: LoginAnswer, options: Abortable = {}): Promise<LoginProblem | null> {
    const { problem } = await this.#api.json<{ problem: LoginProblem | null }>('POST', path`/logins/questions/${id}`, { body: answer, ...options });
    return problem;
  }
}
