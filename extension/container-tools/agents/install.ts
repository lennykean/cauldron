// Brings the program of an agent into a container. The page downloads it, so the container needs neither npm nor
// a network for that.

import { ApiError } from '@cauldron/api-client';
import { STARTERS, type Clients, type Surroundings } from '../place.ts';
import { DOWNLOADS, isAgentDownloads } from './downloads.ts';
import type { Agent, System } from './kinds.ts';
import { readTar } from './tar.ts';

const REGISTRY = 'https://registry.npmjs.org';
// As for images in server/registry.ts. One silent connection must not hold up all projects.
const IDLE_TIMEOUT = 60_000;
const packages = { volume: DOWNLOADS.Name };
const VERSION = /^\d[\w.+-]*$/;
/** Each program is in `NAME/VERSION/` here. */
export const FOLDER = '/opt/cauldron-agents';

/** A version folder can exist before unpacking finishes. The caller checks the executable. */
export async function previousPrograms({ files }: Clients['cauldron'], container: string, id: string, command: string, signal?: AbortSignal): Promise<string[]> {
  const folder = `${FOLDER}/${id}`;
  const versions = await files.list({ container }, folder, { signal }).catch(missing);
  return (versions ?? []).map(({ name }) => name).filter((name) => VERSION.test(name)).sort(byVersion).reverse()
    .map((version) => `${folder}/${version}/${command}`);
}

/** The path of the program, if the container has it. */
export async function findAgent({ cauldron }: Clients, { container, env }: Surroundings, { id, command }: Agent): Promise<string | undefined> {
  const stat = (path: string) => cauldron.files.stat({ container }, path, { follow: true }).catch(missing);
  const places = (env.PATH ?? '').split(':').filter((folder) => folder.startsWith('/') && folder !== STARTERS);
  // Like a shell, skip PATH entries that are files or link loops; only stop if the engine itself fails.
  const found = await Promise.all(places.map((folder) => cauldron.files.stat({ container }, `${folder}/${command}`, { follow: true }).catch(skipPathEntry)));
  const index = found.findIndex((entry) => entry?.type === 'file');
  if (index >= 0) return `${places[index]}/${command}`;
  for (const program of await previousPrograms(cauldron, container, id, command)) {
    if ((await stat(program))?.type === 'file') return program;
  }
  return undefined;
}

/** Two windows in the same project share the unfinished file as well as the final program. */
export function installAgent(clients: Clients, place: Surroundings, agent: Agent, onProgress: (text: string) => void): Promise<string> {
  return installInTurn(`install ${agent.id} in ${place.container}`, clients.gone, onProgress, async () => {
    const found = await findAgent(clients, place, agent);
    return found ?? installPackage(clients, place.container, agent, onProgress);
  });
}

/** The caller holds the container's install lock and has already checked for an existing program. */
export async function installPackage(
  clients: Clients, container: string, agent: Agent, onProgress: (text: string) => void, check?: () => void,
): Promise<string> {
  const { name, file } = agent.package(await systemOf(clients, container));
  // Another project may still be saving the same package. Let it finish before looking for ours.
  const ready = Promise.withResolvers<string>();
  installInTurn(`${DOWNLOADS.Name} ${name}`, clients.gone, onProgress, async () => {
    try {
      // The preset may have changed while another project held the package lock.
      check?.();
      onProgress(`Finding ${agent.name}`);
      const metadata = await download(`${REGISTRY}/${name}/latest`);
      const { version, dist } = JSON.parse(await metadata.text()) as { version: string; dist: { tarball: string; integrity: string } };
      if (!VERSION.test(version)) throw new Error(`${name} has no valid version`);

      const path = `/${encodeURIComponent(name)}.tgz`;
      const saved = await savedPackage(clients, path, dist.integrity, () => onProgress(`Checking ${agent.name}`));
      let archive = saved;
      if (!archive) {
        check?.();
        onProgress(`Downloading ${agent.name}`);
        archive = await download(dist.tarball, (done, all) => onProgress(`Downloading ${agent.name}, ${megabytes(done)}${all ? ` of ${megabytes(all)}` : ''} MB`));
        if (!(await matches(archive, dist.integrity))) throw new Error(`The download of ${agent.name} is damaged`);
      }
      check?.();
      onProgress(`Installing ${agent.name}`);
      const program = await unpack(clients, container, agent, version, file, archive);
      // Let the agent start right away while the package lock stays held until the shared copy is saved.
      ready.resolve(program);
      if (!saved) await keepPackage(clients, path, archive);
    } catch (error) {
      ready.reject(error);
    }
  }).catch(ready.reject);
  return ready.promise;
}

export function installInTurn<T>(key: string, signal: AbortSignal | undefined, onProgress: (text: string) => void, run: () => Promise<T>): Promise<T> {
  return navigator.locks.request(key, { ifAvailable: true }, (lock) => {
    signal?.throwIfAborted();
    if (lock) return run();
    onProgress('Installation queued');
    return navigator.locks.request(key, { signal }, run);
  });
}

async function unpack({ cauldron: { files } }: Clients, container: string, agent: Agent, version: string, file: string, archive: Blob): Promise<string> {
  const folder = `${FOLDER}/${agent.id}`;
  await files.createFolder({ container }, `${folder}/${version}`);
  const program = `${folder}/${version}/${agent.command}`;
  const unpacked = archive.stream().pipeThrough(new DecompressionStream('gzip'));
  for await (const { path, content } of readTar(unpacked)) {
    if (path !== `package/${file}`) continue;
    // Nobody should find half a program after a sudden end.
    await files.write({ container }, `${program}.part`, content, { mode: 0o755 });
    await files.move({ container }, `${program}.part`, program);
    return program;
  }
  throw new Error(`The package of ${agent.name} has no ${file}`);
}

function missing(error: unknown): undefined {
  if (error instanceof ApiError && error.status === 404) return;
  throw error;
}

function skipPathEntry(error: unknown): undefined {
  if (error instanceof ApiError && error.status < 502) return;
  throw error;
}

async function savedPackage({ docker, cauldron }: Clients, path: string, integrity: string, checking: () => void): Promise<Blob | undefined> {
  try {
    const volume = await docker.volumes.inspect(DOWNLOADS.Name).catch(missing);
    if (!volume || !isAgentDownloads(volume)) return;
    if ((await cauldron.files.stat(packages, path).catch(missing))?.type !== 'file') return;
    checking();
    const body = await cauldron.files.stream(packages, path);
    const archive = await new Response(body as ReadableStream<Uint8Array<ArrayBuffer>>).blob();
    if (await matches(archive, integrity)) return archive;
  } catch (error) {
    console.warn('Could not read the saved package', error);
  }
  return undefined;
}

// Install first. Avoid spending the last GB on another copy, just as for translated programs.
async function keepPackage({ docker, cauldron }: Clients, path: string, archive: Blob): Promise<void> {
  const skipped = (reason: string) => console.info('Did not save a copy of the agent download because ' + reason);
  try {
    const { space } = await cauldron.machine();
    if (!space) return skipped('the machine did not report its free space');
    if (space.free < archive.size + 1e9) return skipped('the disk would have less than 1 GB free');
    const volume = (await docker.volumes.inspect(DOWNLOADS.Name).catch(missing)) ?? await docker.volumes.create(DOWNLOADS);
    if (!isAgentDownloads(volume)) return skipped(`the volume ${DOWNLOADS.Name} has another use`);
    const entry = await cauldron.files.stat(packages, path).catch(missing);
    if (entry && entry.type !== 'file') return skipped(`${path} is not a file`);
    await cauldron.files.write(packages, path, archive.stream());
  } catch (error) {
    console.warn('Could not keep the package', error);
  }
}

async function systemOf({ docker, cauldron }: Clients, container: string): Promise<System> {
  const [{ Image }, libraries] = await Promise.all([docker.containers.inspect(container), cauldron.files.list({ container }, '/lib').catch(missing)]);
  const { Architecture } = await docker.images.inspect(Image);
  return { architecture: Architecture === 'arm64' ? 'arm64' : 'x64', isMusl: libraries?.some(({ name }) => name.startsWith('ld-musl-')) ?? false };
}

async function download(address: string, onProgress?: (done: number, all: number) => void): Promise<Blob> {
  const { host, pathname } = new URL(address);
  const stop = new AbortController();
  const stalled = () => stop.abort(new Error(`${host} sent no data for ${IDLE_TIMEOUT / 1000} seconds while downloading ${pathname}; check the network and try again.`));
  let timer = setTimeout(stalled, IDLE_TIMEOUT);
  try {
    const answer = await fetch(address, { signal: stop.signal }).catch(() => {
      throw new Error(`${host} does not answer; check the network and try again.`);
    });
    if (!answer.ok) throw new Error(`${host} says ${answer.status} for ${pathname}`);
    if (!answer.body) throw new Error(`${host} sent no data for ${pathname}`);
    const all = Number(answer.headers.get('content-length') ?? 0);
    let done = 0;
    const count = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
      transform(chunk, controller) {
        if (!chunk.length) return;
        clearTimeout(timer);
        timer = setTimeout(stalled, IDLE_TIMEOUT);
        onProgress?.((done += chunk.length), all);
        controller.enqueue(chunk);
      },
    });
    return await new Response(answer.body.pipeThrough(count, { signal: stop.signal })).blob();
  } catch (error) {
    if (stop.signal.aborted) throw stop.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** `sha512-` and the digest in Base64, as npm writes it. */
async function matches(archive: Blob, integrity: string): Promise<boolean> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', await archive.arrayBuffer()));
  const found = `sha512-${btoa(String.fromCharCode(...digest))}`;
  return integrity.split(' ').includes(found);
}

const megabytes = (bytes: number) => Math.round(bytes / 1e6);

function byVersion(a: string, b: string): number {
  return a.localeCompare(b, 'en', { numeric: true });
}
