import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { EnvironmentNeed, LoginAnswer, LoginAsker, LoginQuestion, LoginWant } from '@cauldron/api-client';
import { oneAtATime, type DialogAnswer, type DialogContent, type DialogPlace } from '../src/dialog.ts';
import { showQuestions, type QuestionsOptions } from '../src/questions.ts';

const push: LoginAsker = { project: { id: '1', name: 'shop' }, container: 'shop-dev', command: 'git push', startedBy: null, agent: null };
const need = (name: string): EnvironmentNeed => ({ kind: 'variable', name, why: '', isOptional: false, default: null, write: false, state: 'missing' });

class Engine {
  readonly answers: LoginAnswer[] = [];
  readonly answered: string[] = [];
  readonly seen: string[] = [];
  #open: LoginQuestion[] = [];
  #follower: ReadableStreamDefaultController<LoginQuestion[]> | undefined;
  #left = Promise.withResolvers<void>();

  readonly logins: QuestionsOptions['logins'] = {
    add: async () => { throw new Error('unused'); },
    followQuestions: async ({ signal } = {}) => new ReadableStream({
      start: (controller) => {
        this.#follower = controller;
        signal!.addEventListener('abort', () => controller.close());
        this.#tell();
      },
    }),
    answer: async (id, answer) => {
      this.answered.push(id);
      this.answers.push(answer);
      this.withdraw(id);
      return null;
    },
    seen: async (id) => void this.seen.push(id),
  };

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

  replace(wants: LoginWant, more: Partial<LoginQuestion>): Promise<void> {
    this.#open = [];
    this.#left.resolve();
    return this.ask(wants, more);
  }

  #tell = () => this.#follower?.enqueue([...this.#open]);
}

let answers: ((content: DialogContent) => DialogAnswer | Promise<DialogAnswer>)[];
let shown: DialogContent[];
let places: DialogPlace[];
let engine: Engine;
let end: AbortController;
let open: number;

const press = (button: string, values: Record<string, string> = {}) => void answers.push(() => ({ button, values }));
const nothing = () => new Promise<never>(() => {});
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  [answers, shown, places, engine, end, open] = [[], [], [], new Engine(), new AbortController(), 0];
  const showDialog = oneAtATime((place) => {
    places.push(place);
    assert.equal(++open, 1, 'only one dialog at a time');
    return {
      async ask(content) {
        if (content.progress && !answers.length) return nothing();
        shown.push(content);
        const answer = answers.shift();
        return answer ? answer(content) : nothing();
      },
      close: () => void open--,
    };
  });
  void showQuestions({ logins: engine.logins, showDialog, store: async () => {}, sinceLastInput: () => 0, isVisible: () => true }, end.signal);
});
afterEach(() => {
  end.abort();
  assert.equal(open, 0);
});

describe('replacing an open needs form', () => {
  const opening: LoginWant = { kind: 'needs', form: 'opening', needs: ['COLOR', 'TITLE'].map((name) => ({ need: need(name), offers: [] })) };
  const title = { ...opening, needs: opening.needs.slice(1) };
  const values = { COLOR: 'green', TITLE: 'stone' };

  it('shows changes to the same form in place, marks them fromOutside, and answers only its latest question', async () => {
    void engine.ask(opening, { id: 'before' });
    await settled();
    assert.equal(open, 1);
    assert.equal(shown[0]!.fromOutside, undefined);
    void engine.replace(title, { id: 'changed' });
    await settled();
    assert.equal(shown[1]!.fromOutside, true);
    press('give', values);
    await engine.replace(opening, { id: 'after' });
    assert.equal(shown[2]!.fromOutside, true);
    assert.deepEqual(places, ['corner']);
    assert.deepEqual(engine.seen, ['before', 'changed', 'after']);
    assert.deepEqual(engine.answered, ['after']);
    assert.equal(shown[1]!.title, '“shop” needs TITLE');
    assert.equal(shown[2]!.title, shown[0]!.title);
    assert.deepEqual(engine.answers[0]!.needs, [
      { kind: 'variable', name: 'COLOR', value: 'green' },
      { kind: 'variable', name: 'TITLE', value: 'stone' },
    ]);
  });

  it('ignores a reply that arrives after the question has changed', async () => {
    const late = Promise.withResolvers<DialogAnswer>();
    answers.push(() => late.promise);
    void engine.ask(opening, { id: 'before' });
    await settled();
    void engine.replace(title, { id: 'after' });
    await settled();
    late.resolve({ button: 'give', values });
    await settled();
    engine.withdraw();
    await settled();
    assert.deepEqual(engine.answered, []);
  });

  it('starts a fresh form for another question, project or later opening', async () => {
    const later = { ...opening, form: 'later' };
    const once: LoginWant = { kind: 'needs', needs: opening.needs };
    void engine.ask(opening);
    await settled();
    void engine.replace(later, {});
    await settled();
    void engine.replace(later, { asker: { ...push, project: { id: 'other', name: 'shop' } } });
    await settled();
    void engine.replace(once, {});
    await settled();
    press('cancel');
    await engine.replace(once, {});
    assert.deepEqual(places, Array(5).fill('corner'));
    assert.deepEqual(engine.answers, [{ allow: 'no' }]);
  });

  it('closes a withdrawn form even if the same question comes back', async () => {
    void engine.ask(opening, { id: 'same' });
    await settled();
    engine.withdraw();
    await settled();
    assert.equal(open, 0);
    press('cancel');
    await engine.ask(opening, { id: 'same' });
    assert.deepEqual(places, ['corner', 'corner']);
    assert.deepEqual(engine.answers, [{ allow: 'no' }]);
  });

  it('shows an unrelated prompt in its own dialog while a project form is changing', async () => {
    const late = Promise.withResolvers<DialogAnswer>();
    answers.push(() => late.promise);
    void engine.ask(opening, { id: 'project' });
    await settled();
    const stop = engine.replace({ kind: 'act', act: 'stop', what: 'shop-db', command: null, isSocket: false }, { id: 'stop' });
    await settled();
    late.resolve({ button: 'give', values });
    await settled();
    assert.equal(shown[1]!.title, 'Stop shop-db?');
    assert.equal(shown[1]!.fields, undefined);
    assert.equal(shown[1]!.fromOutside, undefined);
    assert.deepEqual(places, ['corner', 'middle']);
    assert.deepEqual(engine.answered, []);
    engine.withdraw();
    await stop;
  });
});
