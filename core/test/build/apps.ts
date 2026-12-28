/**
 * Builds the apps in `apps/` with the real Docker and with our engine, compares the images file by
 * file, runs both, and takes the times: `node test/build/apps.ts unix:///tmp/cauldron.sock [APP...]`.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { differences, Docker, imageLines, type SavedImage } from './docker.ts';

const MIRROR = '127.0.0.1:5001/library/';

/** What an app does: the text of its answers, or of its output. */
const APPS: Record<string, { bases: string[]; run: (side: Side) => Promise<string> }> = {
  page: { bases: ['nginx:alpine'], run: (side) => side.serve(80, ['/', '/style.css', '/health']) },
  c: { bases: ['alpine:3.20'], run: async (side) => (await side.output()) + (await side.output('3')) },
  flask: { bases: ['python:3.13-slim'], run: (side) => side.serve(5000, ['/']) },
  express: { bases: ['node:22-alpine'], run: (side) => side.serve(3000, ['/']) },
  go: { bases: ['golang:1.25-alpine'], run: (side) => side.output() },
};

class Side {
  readonly docker: Docker;
  readonly name: string;
  readonly #isOurs: boolean;
  image = '';
  readonly times: Record<string, number> = {};

  constructor(name: string, docker: Docker, isOurs: boolean) {
    [this.name, this.docker, this.#isOurs] = [name, docker, isOurs];
  }

  async take<T>(what: string, work: () => Promise<T>): Promise<T> {
    const start = performance.now();
    const result = await work();
    this.times[what] = (performance.now() - start) / 1000;
    return result;
  }

  async build(app: string, bases: string[], ...flags: string[]): Promise<void> {
    this.image = `cauldron-build-app-${app}`;
    const folder = join(import.meta.dirname, 'apps', app);
    // Our engine asks the mirror on its own.
    const contexts = bases.flatMap((base) => ['--build-context', `${base}=docker-image://${MIRROR}${base}`]);
    const own = this.#isOurs ? ['build'] : ['buildx', 'build', '--provenance=false', ...contexts];
    await this.docker.must(...own, '--tag', this.image, ...flags, folder);
  }

  async pull(base: string): Promise<void> {
    await this.docker.must('pull', '--quiet', this.#isOurs ? base : `${MIRROR}${base}`);
  }

  async output(...args: string[]): Promise<string> {
    return this.take('run', async () => String(await this.docker.must('run', '--rm', this.image, ...args)));
  }

  /** Starts the server, and asks it for some pages. */
  async serve(port: number, paths: string[]): Promise<string> {
    const id = String(await this.docker.must('run', '--detach', '--publish', `127.0.0.1::${port}`, this.image)).trim();
    try {
      const address = String(await this.docker.must('port', id, String(port))).trim();
      const ask = async (path: string) => {
        const answer = await fetch(`http://${address}${path}`, { signal: AbortSignal.timeout(20_000) });
        return `${answer.status} ${answer.headers.get('content-type')}\n${await answer.text()}`;
      };
      await this.take('run', async () => {
        for (let tries = 0; ; tries++) {
          try {
            return await ask(paths[0]!);
          } catch (error) {
            if (tries > 300) throw new Error(`${error}\n${(await this.docker.run('logs', id)).stderr}`);
            await sleep(100);
          }
        }
      });
      const answers = [];
      for (const path of paths) answers.push(await ask(path));
      return answers.join('\n');
    } finally {
      await this.docker.must('rm', '--force', '--volumes', id);
    }
  }
}

/** Compares the layers that are not from the base image. */
function compare(real: SavedImage, ours: SavedImage): string[] {
  const digests = [real, ours].map(({ config }) => config.rootfs.diff_ids as string[]);
  let base = 0;
  while (digests[0]![base] && digests[0]![base] === digests[1]![base]) base++;
  const lines = [real, ours].map((image) => imageLines(image, image.layers.length - base));
  console.log(`  ${base} layers of the base, ${lines[1]!.layers.length} new ones with ${lines[1]!.layers.flat().length} files`);
  return differences(lines[0]!, lines[1]!);
}

const [host, ...wanted] = process.argv.slice(2);
if (!host) throw new Error('usage: node test/build/apps.ts DOCKER_HOST [APP...]');
const config = mkdtempSync(join(tmpdir(), 'cauldron-build-'));
const real = new Side('Docker', new Docker(), false);
// Without its plugin, Docker's client asks for the old builder.
const ours = new Side('Cauldron', new Docker({ DOCKER_HOST: host, DOCKER_CONFIG: config, DOCKER_BUILDKIT: '0' }), true);
try {
  for (const [name, { bases, run }] of Object.entries(APPS)) {
    if (wanted.length > 0 && !wanted.includes(name)) continue;
    console.log(`${name}: ${readFileSync(join(import.meta.dirname, 'apps', name, 'Dockerfile'), 'utf8').match(/^FROM .*$/m)}`);
    const answers = [];
    for (const side of [real, ours]) {
      await side.take('pull', async () => {
        for (const base of bases) await side.pull(base);
      });
      await side.take('build', () => side.build(name, bases, '--no-cache'));
      await side.take('again', () => side.build(name, bases));
      answers.push(await run(side));
      const times = Object.entries(side.times).map(([what, time]) => `${what} ${time.toFixed(1)} s`);
      console.log(`  ${side.name}: ${times.join(', ')}`);
    }
    console.log(answers[0] === answers[1] ? '  the same answers' : `  DIFFERENT ANSWERS\n${answers.join('\n---\n')}`);
    const found = compare(await real.docker.save(real.image), await ours.docker.save(ours.image));
    console.log(found.length === 0 ? '  the same image' : `  ${found.length} differences\n    ${found.slice(0, 60).join('\n    ')}`);
  }
} finally {
  rmSync(config, { recursive: true });
}
