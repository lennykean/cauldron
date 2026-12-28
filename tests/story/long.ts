// A long session with Claude Code: 200 times it reads, changes and writes files or runs a command, in a project
// with 60 files, and everything stays in its memory. Then a second one does the same while the first one is
// still there. The image and the stand-in for the model are those of agent.ts.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { until } from '../../editor/tests/harness.mjs';
import { begin, copyToVolume, engineOf, run, start } from './containers.ts';
import { since, type Step, type Story } from './story.ts';

const CONTAINER = 'agent';
const IMAGE = `library/cauldron-agent:${process.env.STORY_AGENT}`;
const FILES = 60;
const CALLS = 200;

export const long: Step[] = [
  {
    name: 'project',
    title: 'They have a project with many files',
    seconds: 200,
    async play(story) {
      story.editor = await story.open();
      story.engine = await engineOf(story.editor.page);
      await copyToVolume(story.engine, makeProject(), 'project');
      await start(story.engine, CONTAINER, { Image: IMAGE, Cmd: ['sleep', 'infinity'], HostConfig: { NetworkMode: 'none', Binds: ['project:/project'] } });
      await run(story.engine, CONTAINER, 'for name in one two; do cp -r /project /work/$name; done');
      await begin(story.engine, CONTAINER, 'exec node /opt/model.ts --speed 0 --scripts /project/scripts.json');
      return `${FILES} files`;
    },
  },
  { name: 'one', title: 'Claude Code goes through the whole project', needs: ['project'], seconds: 900, play: (story) => goThrough(story, 'one') },
  { name: 'two', title: 'A second one does the same, and the first one stays', needs: ['one'], seconds: 900, play: (story) => goThrough(story, 'two') },
];

async function goThrough({ editor, engine }: Story, folder: string): Promise<string> {
  await editor!.command('cauldron.openTerminal', (await engine!.docker.containers.inspect(CONTAINER)).Id);
  await until('a new terminal', async () => !/is done now/.test(await editor!.terminal()));
  await editor!.typeInTerminal(`cd /work/${folder} && claude --permission-mode acceptEdits --allowedTools Bash Read Edit Write\r`);
  const screen = async (text: RegExp, seconds: number) => {
    let last = '';
    await until(`${text} in the terminal`, async () => text.test((last = await editor!.terminal())), seconds * 1000).catch((error: Error) => {
      throw new Error(`${error.message}\n${last}`);
    });
  };
  await screen(/trust this folder|^\s*❯/im, 100);
  if (/trust this folder/i.test(await editor!.terminal())) {
    await editor!.press('ArrowDown');
    await editor!.press('Enter');
    await screen(/^\s*❯\s*$/m, 60);
  }
  await editor!.page.keyboard.type('Go through the whole project');
  await screen(/Go through the whole project/, 20);
  const started = performance.now();
  await editor!.page.keyboard.press('Enter');
  await screen(/The whole project is done now/, 700);
  const seen = `It was done after ${since(started)}`;
  const count = Number(await run(engine!, CONTAINER, `cat /work/${folder}/src/*.js | grep -c "^export const version[0-9]* = [1-9]"`));
  if (count !== FILES) throw new Error(`It has changed ${count} of ${FILES} files`);
  const used = await run(engine!, CONTAINER, `grep -h VmRSS $(grep -lx claude /proc/[0-9]*/comm | sed s/comm/status/)`);
  return `${seen}. ${used.trim().replace(/\s+/g, ' ')}`;
}

/** Returns its folder, with a script for the stand-in. */
function makeProject(): string {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-long-'));
  const name = (file: number) => `src/part${file}.js`;
  mkdirSync(join(folder, 'src'));
  for (let file = 0; file < FILES; file++) {
    const lines = Array.from({ length: 400 }, (_, line) => `export function part${file}_${line}(value) { return value * ${line} + ${file}; } // step ${line} of part ${file}`);
    writeFileSync(join(folder, name(file)), [`export const version${file} = 0;`, ...lines, ''].join('\n'));
  }
  const steps: object[] = [];
  for (let turn = 0; steps.length < CALLS; turn++) {
    const file = turn % FILES;
    const version = (count: number) => `export const version${file} = ${count};`;
    const round = Math.floor(turn / FILES);
    steps.push({ read: name(file) }, { edit: name(file), from: version(round), to: version(round + 1) });
    if (turn % 4 === 1) steps.push({ run: `grep -rn "step ${turn} of" src | head -200`, why: 'Searches in all files' });
    if (turn % 8 === 5) steps.push({ write: `notes/${turn}.md`, text: `- A line about part ${turn}\n`.repeat(200) });
  }
  steps.push({ say: 'The whole project is done now.' });
  writeFileSync(join(folder, 'scripts.json'), JSON.stringify([{ when: 'whole project', steps }]));
  return folder;
}
