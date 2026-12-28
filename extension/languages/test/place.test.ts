// Which container gets the server.

import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import type { ContainerTools, Environment } from '../../container-tools/api.ts';
import { languageOf } from '../src/languages.ts';
import { findPlace, isPlace } from '../src/place.ts';

/** The files of the editor. */
let files = new Set<string>();
const exists = async (path: string) => files.has(path);

interface Service {
  /** Which programs it has. */
  has: string[];
  /** From a folder of the project to one in there. */
  mount?: [string, string];
  files?: Record<string, string>;
  isOff?: boolean;
}

function project(own: Service, services: Record<string, Service>): [ContainerTools, Environment] {
  const labels = { 'cauldron.project': 'shop' };
  const all = Object.entries({ 'shop-dev': { ...own, mount: ['', '/workspaces/shop'] as [string, string] }, ...services });
  const list = all.map(([name, { mount, isOff }]) => ({
    Id: name, Names: [`/${name}`], State: isOff ? 'exited' : 'running', Ports: [],
    Labels: name === 'shop-dev' ? labels : { ...labels, 'com.docker.compose.service': name },
    Mounts: mount ? [{ Source: `/var/lib/docker/volumes/shop/_data${mount[0]}`, Destination: mount[1] }] : [],
  }));
  const open = (name: string): Environment => {
    const { has, files = {} } = all.find(([one]) => one === name)![1];
    const spawn = (_: string, [, script, , ...args]: string[]) => {
      const isLook = script!.includes('command -v');
      const found = has.some((program) => script!.includes(program));
      const text = isLook ? (found ? 'the version\n' : '') : args.map((path) => `${files[path] ?? ''}\n`).join('');
      const stream = (text: string) => new Blob([text]).stream();
      return { stdin: new WritableStream(), stdout: stream(text), stderr: stream(''), ended: Promise.resolve({ code: isLook && !found ? 1 : 0 }) };
    };
    return { container: name, name, folder: name === 'shop-dev' ? '/workspaces/shop' : '/app', spawn } as unknown as Environment;
  };
  const tools = { docker: { containers: { list: async ({ all }: { all?: boolean } = {}) => list.filter(({ State }) => all || State === 'running') } }, open: async (name: string) => open(name) };
  return [tools as unknown as ContainerTools, open('shop-dev')];
}

const python = languageOf('python')!;
const file = '/workspaces/shop/api/main.py';

async function placeOf(own: Service, services: Record<string, Service>, language = python, path = file) {
  const place = await findPlace(path, language, ...project(own, services), exists);
  return isPlace(place) ? [place.name, place.folder] : place;
}

test('takes the service that has the packages, also if the dev container has Python', async () => {
  deepEqual(await placeOf({ has: ['python'] }, { db: { has: [] }, api: { has: ['python'], mount: ['/api', '/app'] } }), ['api', '/app']);
});

test('takes the dev container if its packages are there', async () => {
  files = new Set(['/workspaces/shop/api/requirements.txt', '/workspaces/shop/api/.venv']);
  deepEqual(await placeOf({ has: ['python'] }, { api: { has: ['python'], mount: ['/api', '/app'] } }), ['shop-dev', '/workspaces/shop/api']);
  files = new Set();
});

test('finds a copy in an image, and leaves out others with Python', async () => {
  const copied = { has: ['python'], files: { '/app/main.py': '1 2' } };
  deepEqual(await placeOf({ has: [], files: { [file]: '1 2' } }, { other: { has: ['python'] }, api: copied }), ['api', '/app']);
});

test('begins where the module begins', async () => {
  files = new Set(['/workspaces/shop/api/go.mod', '/workspaces/shop/api/cmd']);
  const go = languageOf('go')!;
  deepEqual(await placeOf({ has: ['python'] }, { api: { has: ['go env'], mount: ['', '/src'] } }, go, '/workspaces/shop/api/cmd/main.go'), ['api', '/src/api']);
  files = new Set();
});

test('says what does not run', async () => {
  const off = { api: { has: ['python'], mount: ['/api', '/app'] as [string, string], isOff: true } };
  deepEqual(await placeOf({ has: [] }, off), { tried: ['shop-dev'], stopped: ['api'] });
  deepEqual(await placeOf({ has: ['python'] }, off), ['shop-dev', '/workspaces/shop']);
});

test('knows other kinds of files of a language', () => {
  equal(languageOf('go.mod')?.name, 'Go');
  equal(languageOf('rust'), undefined);
});
