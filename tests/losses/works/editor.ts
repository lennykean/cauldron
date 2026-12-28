// Files that the editor saves. The page sends them as messages and not over HTTP, and from there on both ways are the
// same. After the answer, the page shows the file as saved, and nothing else has its text any more.
import { ask, request } from '../cauldron.ts';
import type { Confirmed, Finding, Work } from '../work.ts';

const VOLUME = 'project';
const PATHS = ['/README.md', '/src/index.ts', '/src/App.tsx', '/src/data.json', '/package.json', '/new.txt'];

function content(path: string, version: number): string {
  const line = `${path} ${version}\n`;
  return line.repeat(1 + ((version * 7919) % 400));
}

const address = (path: string) => `/cauldron/v1/files/content?volume=${VOLUME}&path=${encodeURIComponent(path)}`;

export function editor(): Work {
  const confirmed = new Map<string, Confirmed>();
  /** The newest version that was sent, whether or not it was confirmed. */
  const sent = new Map<string, number>();
  let version = 0;

  return {
    name: 'editor',

    async prepare(cauldron) {
      await ask(cauldron, 'POST', '/volumes/create', { Name: VOLUME });
      await ask(cauldron, 'POST', `/cauldron/v1/files/folder?volume=${VOLUME}&path=/src`);
    },

    async work(cauldron, random, note) {
      for (;;) {
        const path = PATHS[random(PATHS.length)]!;
        sent.set(path, ++version);
        const { status, body } = await request(cauldron, 'POST', address(path), content(path, version), 'application/octet-stream');
        // Then the old file has to stay, and the page says that this one is not saved.
        if (status >= 300 && /no space/i.test(body.toString())) continue;
        if (status >= 300) throw new Error(`Saving ${path}: ${status} ${body}`);
        confirmed.set(path, { version, at: performance.now() });
        note();
        await new Promise((resolve) => setTimeout(resolve, random(300)));
      }
    },

    async check(cauldron, end) {
      const found: Finding[] = [];
      for (const path of PATHS) {
        const last = confirmed.get(path);
        const { status, body } = await request(cauldron, 'GET', address(path));
        const text = body.toString();
        if (status === 404) {
          if (last) found.push({ kind: 'lost', wasSafe: true, text: `${path} is gone, version ${last.version} was saved`, age: end - last.at });
          confirmed.delete(path);
          continue;
        }
        const actual = Number(/^\S+ (\d+)\n/.exec(text)?.[1]);
        const wasBegun = (sent.get(path) ?? 0) > (last?.version ?? 0);
        if (text !== content(path, actual)) {
          // A save replaces the whole file at once.
          found.push({ kind: 'damaged', wasSafe: true, text: `${path} has ${text.length} characters that are no version of it${wasBegun ? ', in the middle of a save' : ''}: ${JSON.stringify(text.slice(0, 60))}` });
          await request(cauldron, 'POST', address(path), content(path, last?.version ?? 0), 'application/octet-stream');
        } else if (last && actual < last.version) {
          found.push({ kind: 'lost', wasSafe: true, text: `${path} has version ${actual}, and ${last.version} was saved`, age: end - last.at });
        }
        confirmed.set(path, { version: Number.isNaN(actual) ? (last?.version ?? 0) : actual, at: -Infinity });
      }
      return found;
    },
  };
}
