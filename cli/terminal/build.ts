// Builds the image of Cauldron's terminal. The same input makes the same bytes.
//
//   node cli/terminal/build.ts
//
// Its first layer is the one of cauldron/tools, from cli/tools: all programs are in /opt/cauldron.
// The second one makes a system of them, with links in the usual places and files in /etc.
//
// dist/terminal.json and dist/terminal.tar are the config and the second layer. machine/build.ts
// takes them, so that the engine has the image without a download. dist/image.tar has everything,
// for `docker load`.
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { Entry } from '../tools/archive.ts';
import { buildTools, busybox, FOLDER, type Programs, toolFiles } from '../tools/build.ts';
import { buildImage, Files, type Image } from '../tools/image.ts';

export const NAME = 'cauldron/terminal:latest';

const here = import.meta.dirname;

/** What the terminal has besides the tools. */
function systemFiles(tools: Files): Files {
  const files = new Files();
  // The same folders as in Alpine.
  for (const folder of ['dev', 'home', 'lib', 'media', 'mnt', 'opt', 'proc', 'run', 'srv', 'sys']) files.add(folder);
  for (const folder of ['usr/lib', 'usr/local/bin', 'usr/local/sbin', 'var/log']) files.add(folder);
  files.add('root', {}, 0o700);
  files.add('tmp', {}, 0o1777);
  files.add('var/run', { link: '../run' });
  // Scripts call many programs by their full path. These are at the same places as in Alpine.
  const usual = new Map(['/bin/busybox', '/bin/ash', '/bin/sh', ...busybox().links].map((path) => [basename(path), path.slice(1)]));
  const folder = `${FOLDER}/bin/`;
  for (const path of tools.entries.keys()) {
    if (!path.startsWith(folder)) continue;
    const name = path.slice(folder.length);
    files.add(usual.get(name) ?? `usr/bin/${name}`, { link: `/${path}` });
  }
  files.addFolder(`${here}/files`);
  return files;
}

/** All files of the image, by their path, for tests. `parts` are the ones that they need. */
export function imageFiles(programs: Programs, parts: string[][] = []): Map<string, Entry> {
  const tools = toolFiles(programs, parts);
  return new Map([...tools.entries, ...systemFiles(tools).entries]);
}

export function buildTerminal(tools: Files): Image & { layer: Buffer } {
  const layer = systemFiles(tools).layer();
  const config = {
    Env: ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'TERM=xterm-256color', 'ENV=/etc/shrc'],
    Cmd: ['/bin/sh', '-l'],
    WorkingDir: '/root',
    // The files of a Compose project have to be in a volume.
    Volumes: { '/root': {} },
    Labels: {
      'cauldron.own': 'cauldron/terminal',
      'org.opencontainers.image.title': "Cauldron's terminal",
      'org.opencontainers.image.description': 'A shell with the command cauldron. Start it with -v /var/run/docker.sock:/var/run/docker.sock',
    },
  };
  return { ...buildImage(NAME, [tools.layer(), layer], config, 'cli/terminal/build.ts'), layer };
}

if (import.meta.main) {
  const dist = `${here}/dist`;
  mkdirSync(dist, { recursive: true });
  const { id, config, layer, archive } = buildTerminal(buildTools());
  writeFileSync(`${dist}/terminal.json`, config);
  writeFileSync(`${dist}/terminal.tar`, layer);
  writeFileSync(`${dist}/image.tar`, archive);
  console.log(`${NAME} ${id}, ${(archive.length / 1e6).toFixed(1)} MB`);
}
