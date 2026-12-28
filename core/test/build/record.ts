/**
 * Builds the Dockerfiles in `crates/dockerfile/tests/cases` with the real Docker, and saves what
 * comes out for the tests: `node test/build/record.ts [NAME...]`.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseImages, crate, readCases, writeContext, type Case } from './cases.ts';
import { describe, Docker } from './docker.ts';

const MIRROR = '127.0.0.1:5001/library/';
const PREFIX = 'cauldron-build-';
const docker = new Docker();
const wanted = process.argv.slice(2);
const folder = mkdtempSync(join(tmpdir(), 'cauldron-build-'));
/** The digests of the layers of base images. */
const known = new Set<string>();

try {
  writeContext(join(folder, 'context'));
  const bases: Record<string, unknown> = {};
  for (const name of ['alpine', 'busybox']) {
    await docker.must('pull', '--quiet', `${MIRROR}${name}`);
    // Without a tag, Docker saves all images with this name.
    const { config } = await docker.save(`${MIRROR}${name}:latest`);
    for (const layer of config.rootfs.diff_ids) known.add(layer);
    bases[name] = config;
  }
  update('bases', bases);
  await record('good', build);
  await record('wrong', fail);
  await record('warnings', check);
} finally {
  rmSync(folder, { recursive: true });
}

function flags({ name, flags, dockerfile }: Case): string[] {
  const file = join(folder, `${name}.Dockerfile`);
  writeFileSync(file, dockerfile);
  const contexts = baseImages({ name, flags, dockerfile }).flatMap((image) => ['--build-context', `${image}=docker-image://${MIRROR}${image}`]);
  return [...flags, ...contexts, '--file', file, join(folder, 'context')];
}

/** The config, and the files of every layer that is not from the base image. */
async function build(one: Case): Promise<unknown> {
  await docker.must('buildx', 'build', '--quiet', '--provenance=false', '--tag', `${PREFIX}${one.name}`, ...flags(one));
  const { config, layers } = await docker.save(`${PREFIX}${one.name}`);
  return { config, layers: layers.filter((_, index) => !known.has(config.rootfs.diff_ids[index])).map(describe) };
}

/** What Docker says, from the lines of the Dockerfile on. */
async function fail(one: Case): Promise<unknown> {
  const { status, stderr } = await docker.run('buildx', 'build', '--progress=plain', ...flags(one));
  if (status === 0) throw new Error(`${one.name} works in Docker`);
  const excerpt = /^\S+:\d+\n-{20}\n[^]*?-{20}\n/m.exec(stderr)?.[0].replaceAll(`${one.name}.Dockerfile`, 'Dockerfile');
  // The third part depends on which of two threads in Docker is faster, and the IDs are random.
  const message = /^ERROR: (?:failed to build: )?(?:failed to solve: )?(?:failed to run Build function: )?([^]*)$/m.exec(stderr)?.[1];
  return { message: message?.trim().replace(/ of ref \w+::\w+/, ''), excerpt };
}

async function check(one: Case): Promise<unknown> {
  const { stdout } = await docker.run('buildx', 'build', '--call=check,format=json', ...flags(one));
  const { warnings, buildError } = JSON.parse(stdout.toString());
  if (buildError) throw new Error(`${one.name}: ${JSON.stringify(buildError)}`);
  return (warnings ?? []).map(({ ruleName, detail, url, location }: any) => ({ rule: ruleName, detail, url, lines: location.ranges.map(({ start, end }: any) => [start.line, end.line]) }));
}

async function record(file: string, run: (one: Case) => Promise<unknown>): Promise<void> {
  const results: Record<string, unknown> = {};
  for (const one of readCases(`${file}.txt`).filter(({ name }) => wanted.length === 0 || wanted.includes(name))) {
    try {
      results[one.name] = await run(one);
      console.log(`${file} ${one.name}`);
    } catch (error) {
      console.log(`${file} ${one.name}: FAILED\n${(error as Error).message}`);
      process.exitCode = 1;
    }
  }
  update(file, results);
}

function update(file: string, results: Record<string, unknown>): void {
  const path = join(crate, 'recorded', `${file}.json`);
  let old = {};
  if (wanted.length > 0) old = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, `${JSON.stringify({ ...old, ...results }, null, 1)}\n`);
}
