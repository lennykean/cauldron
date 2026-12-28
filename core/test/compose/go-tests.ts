/**
 * The scenarios in Docker Compose's own tests: which commands they run in which folder. What they
 * check does not matter here, because the real one runs next to ours.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export interface Step {
  program: 'compose' | 'docker';
  args: string[];
  env: Record<string, string>;
  input?: string;
  /** New contents of files in the project's folder, before the command. */
  files?: Record<string, string>;
  /** New contents of files while the command runs, one after the other. */
  changes?: Change[];
  /** Presses Ctrl+C when the output has this text, or has it again after the last change. */
  interruptAfter?: string;
  /** Both programs change places. Each of them has to go on with what the other one has made. */
  isSwapped?: boolean;
}

export interface Change {
  /** Both programs have printed this since the last change. */
  after: string;
  /** Without a text, the file goes. */
  files: Record<string, string | null>;
}

export interface Scenario {
  name: string;
  /** Is copied. */
  folder: string;
  file?: string;
  env: Record<string, string>;
  steps: Step[];
  /** Images that nobody has here are replaced by a small one. */
  pretend?: boolean;
}

/** Stands for the name of the project. */
export const PROJECT = '<project>';

class Unknown extends Error {}

/** If a text, a letter in quotes or a comment starts at `at`, this is its last letter. Otherwise it is `at`. */
function lastOf(code: string, at: number): number {
  const patterns = { '"': /"(?:[^"\\]|\\.)*"/y, '`': /`[^`]*`/y, "'": /'(?:[^'\\]|\\.)*'/y, '/': /\/\/.*|\/\*[^]*?\*\//y };
  const pattern = patterns[code[at] as keyof typeof patterns];
  if (!pattern) return at;
  pattern.lastIndex = at;
  return at + Math.max(0, (pattern.exec(code)?.[0].length ?? 0) - 1);
}

/** The end of the brackets that open at `start`. */
function closing(code: string, start: number): number {
  let depth = 0;
  for (let at = start; at < code.length; at++) {
    at = lastOf(code, at);
    if ('([{'.includes(code[at]!)) depth++;
    else if (')]}'.includes(code[at]!) && --depth === 0) return at;
  }
  throw new Unknown('a bracket has no end');
}

/** Splits at `separator`, but not inside of brackets and texts. */
function split(code: string, separator: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let at = 0; at < code.length; at++) {
    const letter = code[at]!;
    if ('([{'.includes(letter)) at = closing(code, at);
    else if (letter === separator) {
      parts.push(code.slice(start, at));
      start = at + 1;
    } else at = lastOf(code, at);
  }
  parts.push(code.slice(start));
  return parts.map((part) => part.replace(/^\s*\/\/.*$/gm, '').trim()).filter((part) => part !== '');
}

/** The value of a Go expression with texts. */
function text(expression: string, variables: Map<string, string>): string {
  const parts = split(expression, '+');
  return parts
    .map((part) => {
      if (/^`[^`]*`$/.test(part)) return part.slice(1, -1);
      if (/^"(?:[^"\\]|\\.)*"$/.test(part)) return JSON.parse(part) as string;
      if (part === 's.Project()') return PROJECT;
      const known = variables.get(part);
      if (known === undefined) throw new Unknown(part);
      return known;
    })
    .join('');
}

const texts = (list: string, variables: Map<string, string>) => split(list, ',').map((item) => text(item, variables));
const pairs = (list: string[]) => Object.fromEntries(list.map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));

/** The arguments of all calls of `name`, with what follows each call. */
function* calls(code: string, name: string): Generator<{ list: string; rest: string }> {
  for (const { index } of code.matchAll(new RegExp(String.raw`(?<!\w)${name}\(`, 'g'))) {
    const start = index + name.length;
    const end = closing(code, start);
    yield { list: code.slice(start + 1, end), rest: code.slice(end + 1) };
  }
}

function step(action: string, variables: Map<string, string>): Step {
  const name = action.slice(0, action.indexOf('('));
  const end = closing(action, name.length);
  const found: Step = { program: name === 'ComposeCmd' ? 'compose' : 'docker', args: texts(action.slice(name.length + 1, end), variables), env: {} };
  for (const { list } of calls(action.slice(end + 1), 'WithEnv')) Object.assign(found.env, pairs(texts(list, variables)));
  for (const { list } of calls(action.slice(end + 1), 'WithStdin')) found.input = text(list, variables);
  return found;
}

function scenario(test: string, body: string, data: string): Scenario {
  if (/\bt\.Run\(|FromRemote\(|os\.|\.Dir\(\)/.test(body)) throw new Unknown('it does more than its steps');
  const variables = new Map<string, string>();
  for (const [, name, value] of body.matchAll(/^\t(?:const )?(\w+) :?= (["`s].*)$/gm)) {
    try {
      variables.set(name!, text(value!, variables));
    } catch {
      // Then the steps that need it cannot be read.
    }
  }
  const found: Scenario = { name: test, folder: join(data, test), env: {}, steps: [] };
  for (const { list } of calls(body, 'Step')) {
    // The rest of each step are the checks, and other actions only look at something.
    const action = split(list, ',')[1]!;
    if (/^(ComposeCmd|DockerCmd)\(/.test(action)) found.steps.push(step(action, variables));
  }
  for (const { list } of calls(body.replace(/WithEnv\(/g, 'Other('), 'Env')) Object.assign(found.env, pairs(texts(list, variables)));
  for (const { list } of calls(body, 'FromFile')) found.file = text(list, variables);
  if (!existsSync(found.folder)) throw new Unknown('it has no folder');
  if (found.steps.length === 0) throw new Unknown('it has no steps');
  return found;
}

/** Reads the tests in a folder. `skipped` says why some cannot be read. */
export function readTests(folder: string): { scenarios: Scenario[]; skipped: Map<string, string> } {
  const scenarios: Scenario[] = [];
  const skipped = new Map<string, string>();
  for (const file of readdirSync(folder).filter((name) => name.endsWith('_test.go'))) {
    const code = readFileSync(join(folder, file), 'utf8');
    for (const [, name, body] of code.matchAll(/^func (Test\w+)\(t \*testing\.T\) \{\n([^]*?)^\}/gm)) {
      if (!body!.includes('NewScenario(')) continue;
      try {
        scenarios.push(scenario(name!, body!, join(folder, 'testdata')));
      } catch (error) {
        if (!(error instanceof Unknown)) throw error;
        skipped.set(name!, error.message);
      }
    }
  }
  return { scenarios, skipped };
}
