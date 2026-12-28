// The part of `node:test` that the client tests use, for a browser.

type Body = () => unknown;
interface Options {
  concurrency?: boolean;
  /** True, or the reason. */
  skip?: boolean | string;
}

export interface Result {
  name: string;
  milliseconds: number;
  skipped: boolean;
  /** Missing if the test has passed. */
  error?: string;
}

class Suite {
  readonly concurrency: boolean;
  readonly items: (() => Promise<void>)[] = [];
  readonly before: Body[] = [];
  readonly after: Body[] = [];
  readonly afterEach: Body[] = [];

  constructor(concurrency = false) {
    this.concurrency = concurrency;
  }

  async run(): Promise<void> {
    for (const hook of this.before) await hook();
    if (this.concurrency) await Promise.all(this.items.map((item) => item()));
    else for (const item of this.items) await item();
    for (const hook of this.after) await hook();
  }
}

/** A test that takes longer than this has failed. */
const TIMEOUT = 30_000;

const results: Result[] = [];
let current = new Suite();
let path = '';

export function test(name: string, ...rest: [Body] | [Options, Body]): void {
  const [{ skip = false }, body] = rest.length === 1 ? [{} as Options, rest[0]] : rest;
  const suite = current;
  const fullName = `${path}${name}`;
  suite.items.push(async () => {
    if (skip) return void results.push({ name: fullName, milliseconds: 0, skipped: true });
    const start = performance.now();
    let error: string | undefined;
    try {
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('This takes too long')), TIMEOUT)));
      await Promise.race([body(), timeout]).finally(() => clearTimeout(timer));
      for (const hook of suite.afterEach) await hook();
    } catch (reason) {
      error = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
    }
    results.push({ name: fullName, milliseconds: performance.now() - start, skipped: false, error });
  });
}

export function suite(name: string, ...rest: [Body] | [Options, Body]): void {
  const [options, body] = rest.length === 1 ? [{} as Options, rest[0]] : rest;
  const [outer, outerPath] = [current, path];
  const inner = new Suite(options.concurrency);
  [current, path] = [inner, `${path}${name} > `];
  body();
  [current, path] = [outer, outerPath];
  outer.items.push(() => inner.run());
}

export const before = (hook: Body): void => void current.before.push(hook);
export const after = (hook: Body): void => void current.after.push(hook);
export const afterEach = (hook: Body): void => void current.afterEach.push(hook);

/** Runs everything that was registered. An error in a hook counts as a failed test. */
export async function run(): Promise<Result[]> {
  try {
    await current.run();
  } catch (error) {
    results.push({ name: 'a hook', milliseconds: 0, skipped: false, error: error instanceof Error ? error.stack : String(error) });
  }
  current = new Suite();
  return results.splice(0);
}
