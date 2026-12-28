// What the engine itself keeps: containers with their files, images, volumes and networks. Docker keeps everything
// that it has confirmed.
import { setTimeout as sleep } from 'node:timers/promises';
import { ask, docker, request, type Cauldron } from '../cauldron.ts';
import type { Finding, Random, Work } from '../work.ts';

const IMAGE = 'alpine:3.20.5';
/** So that it can tell its own things from those of the other kinds of work. */
const MINE = /^thing-\d+$/;

type Kind = 'container' | 'image' | 'volume' | 'network';

interface Thing {
  kind: Kind;
  /** For an image, without the tag. */
  name: string;
  at: number;
}

export function things(): Work {
  /** Everything that is there, by kind and name. */
  let there = new Map<string, Thing>();
  /** What was removed, and when. */
  let gone = new Map<string, Thing>();
  /** The change that nobody has confirmed yet. Both is right for it. */
  let open: string[] = [];
  let count = 0;

  const key = ({ kind, name }: Pick<Thing, 'kind' | 'name'>) => `${kind} ${name}`;
  const next = () => `thing-${++count}`;

  /** Does something that creates one thing and removes others. */
  async function change(thing: Pick<Thing, 'kind' | 'name'> | null, without: Thing[], act: () => Promise<unknown>): Promise<void> {
    open = [...(thing ? [key(thing)] : []), ...without.map(key)];
    await act();
    const at = performance.now();
    for (const old of without) {
      there.delete(key(old));
      gone.set(key(old), { ...old, at });
    }
    if (thing) there.set(key(thing), { ...thing, at });
    open = [];
  }

  const some = (kind: Kind, random: Random): Thing | undefined => {
    const all = [...there.values()].filter((thing) => thing.kind === kind);
    return all[random(all.length)];
  };

  /** Each container and each image has a file that says which one it is. */
  const actions: ((cauldron: Cauldron, random: Random) => Promise<unknown>)[] = [
    (cauldron) => {
      const name = next();
      return change({ kind: 'volume', name }, [], () => ask(cauldron, 'POST', '/volumes/create', { Name: name }));
    },
    (cauldron) => {
      const name = next();
      return change({ kind: 'network', name }, [], () => ask(cauldron, 'POST', '/networks/create', { Name: name }));
    },
    // The name counts once it runs, but it is there before that.
    async (cauldron) => {
      const name = next();
      const command = ['sh', '-c', `echo ${name} > /new; mv /new /name; sync; exec sleep 1000000`];
      await change({ kind: 'container', name }, [], () => ask(cauldron, 'POST', `/containers/create?name=${name}`, { Image: IMAGE, Cmd: command, HostConfig: { Binds: [`${name}-files:/files`] } }));
      await ask(cauldron, 'POST', `/containers/${name}/start`);
      // The start does not wait for the program, and somebody may make an image of it at once.
      while ((await request(cauldron, 'HEAD', `/containers/${name}/archive?path=/name`)).status !== 200) await sleep(20);
    },
    async (cauldron, random) => {
      const old = some('container', random);
      const name = next();
      if (old) await change({ kind: 'container', name }, [old], () => ask(cauldron, 'POST', `/containers/${old.name}/rename?name=${name}`));
    },
    async (cauldron, random) => {
      const old = some('container', random);
      const name = next();
      if (old) await change({ kind: 'image', name }, [], () => ask(cauldron, 'POST', `/commit?container=${old.name}&repo=${name}&tag=latest`));
    },
    (cauldron) => {
      const name = next();
      return change({ kind: 'image', name }, [], () => docker(cauldron, ['build', '-q', '-t', name, '-'], { input: `FROM ${IMAGE}\nRUN echo ${name} > /name && head -c 3000000 /dev/urandom > /large\n` }));
    },
    async (cauldron, random) => {
      const old = some('image', random);
      const name = next();
      if (old) await change({ kind: 'image', name }, [], () => ask(cauldron, 'POST', `/images/${old.name}/tag?repo=${name}&tag=latest`));
    },
    ...(['container', 'image', 'volume', 'network'] as const).map((kind) => async (cauldron: Cauldron, random: Random) => {
      const old = some(kind, random);
      const path = { container: `/containers/${old?.name}?force=1`, image: `/images/${old?.name}?force=1`, volume: `/volumes/${old?.name}`, network: `/networks/${old?.name}` };
      if (old) await change(null, [old], () => ask(cauldron, 'DELETE', path[kind]));
    }),
  ];

  /** What the engine has now. */
  async function list(cauldron: Cauldron): Promise<Pick<Thing, 'kind' | 'name'>[]> {
    const [containers, images, volumes, networks] = await Promise.all([
      ask<{ Names: string[] }[]>(cauldron, 'GET', '/containers/json?all=1'),
      ask<{ RepoTags: string[] | null }[]>(cauldron, 'GET', '/images/json'),
      ask<{ Volumes: { Name: string }[] }>(cauldron, 'GET', '/volumes'),
      ask<{ Name: string }[]>(cauldron, 'GET', '/networks'),
    ]);
    const all = [
      ...containers.map(({ Names }) => ({ kind: 'container' as const, name: Names[0]!.slice(1) })),
      ...images.flatMap(({ RepoTags }) => (RepoTags ?? []).map((tag) => ({ kind: 'image' as const, name: tag.replace(/:latest$/, '') }))),
      ...volumes.Volumes.map(({ Name }) => ({ kind: 'volume' as const, name: Name })),
      ...networks.map(({ Name }) => ({ kind: 'network' as const, name: Name })),
    ];
    return all.filter(({ name }) => MINE.test(name));
  }

  return {
    name: 'things',

    async prepare(cauldron) {
      await docker(cauldron, ['pull', '-q', IMAGE]);
    },

    async work(cauldron, random, note) {
      for (;;) {
        // Not too many at once, because each one costs time at the next start.
        const isFull = there.size > 14;
        const choice = isFull ? actions.length - 4 + random(4) : random(actions.length);
        await actions[choice]!(cauldron, random);
        note();
      }
    },

    async check(cauldron, end) {
      const found: Finding[] = [];
      const now = await list(cauldron);
      const keys = new Set(now.map(key));
      for (const [name, { at }] of there) {
        if (!keys.has(name) && !open.includes(name)) found.push({ kind: 'lost', wasSafe: true, text: `The ${name} is gone`, age: end - at });
      }
      for (const name of keys) {
        const removed = gone.get(name);
        if (removed && !there.has(name) && !open.includes(name)) found.push({ kind: 'lost', wasSafe: true, text: `The ${name} is there again after it was removed`, age: end - removed.at });
        else if (!there.has(name) && !open.includes(name)) found.push({ kind: 'damaged', wasSafe: true, text: `Nobody has made the ${name}` });
      }
      // Each of them has to work, too.
      for (const { kind, name } of now) {
        const problem = await tryOut(cauldron, kind, name).catch((error: Error) => error.message);
        if (problem) {
          found.push({ kind: 'damaged', wasSafe: !open.includes(key({ kind, name })), text: `The ${kind} ${name}: ${problem}` });
          if (kind === 'container') await request(cauldron, 'DELETE', `/containers/${name}?force=1`);
          if (kind === 'image') await request(cauldron, 'DELETE', `/images/${name}?force=1`);
        }
      }
      const left = await list(cauldron);
      there = new Map(left.map((thing) => [key(thing), { ...thing, at: -Infinity }]));
      gone = new Map();
      open = [];
      return found;
    },
  };
}

/** Whether a thing can be used, or what the problem is. */
async function tryOut(cauldron: Cauldron, kind: Kind, name: string): Promise<string | undefined> {
  if (kind === 'container') {
    await ask(cauldron, 'POST', `/containers/${name}/start`);
    const output = await docker(cauldron, ['exec', name, 'sh', '-c', 'cat /name /etc/alpine-release && ls /files']);
    // It can have had other names before.
    if (!/^thing-\d+\n3\.20\.5\n$/.test(output)) return `It has the files ${JSON.stringify(output)}`;
    await ask(cauldron, 'POST', `/containers/${name}/kill`);
  }
  if (kind === 'image') {
    const output = await docker(cauldron, ['run', '--rm', name, 'sh', '-c', 'cat /name; cat /large 2> /dev/null | wc -c']);
    if (!/^thing-\d+\n(0|3000000)\n$/.test(output)) return `It has the files ${JSON.stringify(output)}`;
  }
  return undefined;
}
