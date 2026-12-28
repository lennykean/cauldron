// The files of containers and volumes.

import { ApiError, CauldronClient, DockerClient, type Connection, type FileEntry, type AnyPlace } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';

export type EntryKind = 'file' | 'directory' | 'unknown';

export interface FileStat {
  kind: EntryKind;
  symlink: boolean;
  ctime: number;
  mtime: number;
  size: number;
}

export interface DirEntry {
  name: string;
  kind: EntryKind;
  symlink: boolean;
  /** Only the engine tells these for each file of a folder. */
  size?: number;
  modified?: number;
}

export type FileErrorCode = 'FileNotFound' | 'FileExists' | 'FileIsADirectory' | 'FileNotADirectory' | 'NoPermissions' | 'Unavailable';

export class ContainerFileError extends Error {
  override name = 'ContainerFileError';
  readonly code: FileErrorCode;

  constructor(code: FileErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Files in a container or a volume. */
export interface PlaceFiles {
  stat(place: AnyPlace, path: string): Promise<FileStat>;
  readDirectory(place: AnyPlace, path: string): Promise<DirEntry[]>;
  readFile(place: AnyPlace, path: string): Promise<Uint8Array>;
  writeFile(place: AnyPlace, path: string, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void>;
  /** The same for a big file. Creates it if it is not there. */
  readStream(place: AnyPlace, path: string): Promise<ReadableStream<Uint8Array>>;
  writeStream(place: AnyPlace, path: string, content: ReadableStream<Uint8Array>): Promise<void>;
  createDirectory(place: AnyPlace, path: string): Promise<void>;
  delete(place: AnyPlace, path: string, options: { recursive: boolean }): Promise<void>;
  rename(place: AnyPlace, from: string, to: string, options: { overwrite: boolean }): Promise<void>;
  /** Only the engine sees which names across containers belong to one file. */
  copy?(place: AnyPlace, from: string, target: AnyPlace, to: string, options?: Transfer): Promise<void>;
}

type Transfer = { overwrite: boolean; move: boolean };

/** Copies a file, or a folder with everything in it. */
export async function copyFiles(filesOf: (place: AnyPlace) => Promise<PlaceFiles>, place: AnyPlace, from: string, target: AnyPlace, to: string, options?: Transfer): Promise<void> {
  const [source, other] = [await filesOf(place), await filesOf(target)];
  if (source.copy && other.copy) return source.copy(place, from, target, to, options);
  // With a plain Docker daemon we cannot check mounts across containers or exchange folders.
  if (options?.move) throw new ContainerFileError('Unavailable', 'Docker cannot check whether two containers share these files. Copy to a new name and check the copy before removing the original.');
  if (options?.overwrite) {
    const present = await other.stat(target, to).then(() => true, (error) => {
      if (error instanceof ContainerFileError && error.code === 'FileNotFound') return false;
      throw error;
    });
    if (present) throw new ContainerFileError('Unavailable', 'Docker cannot safely replace these files. Copy to a new name and check the copy first.');
  }
  const sourcePath = cleanPath(from);
  const targetPath = cleanPath(to);
  if (isSamePlace(place, target) && isInside(sourcePath, targetPath)) {
    throw new ContainerFileError('Unavailable', `${from} cannot be copied into itself`);
  }
  // Snapshot the source tree before creating anything at the destination, so a new
  // folder that appears under the source through another volume mount is not copied back.
  const entries: { from: string; to: string; kind: 'directory' | 'file' }[] = [];
  const collect = async (from: string, to: string): Promise<void> => {
    if ((await source.stat(place, from)).kind !== 'directory') {
      entries.push({ from, to, kind: 'file' });
      return;
    }
    entries.push({ from, to, kind: 'directory' });
    for (const { name, kind } of await source.readDirectory(place, from)) {
      const nextFrom = joinPath(from, name);
      const nextTo = joinPath(to, name);
      if (kind === 'directory') await collect(nextFrom, nextTo);
      else entries.push({ from: nextFrom, to: nextTo, kind: 'file' });
    }
  };
  await collect(sourcePath, targetPath);
  for (const entry of entries) {
    if (entry.kind === 'directory') await other.createDirectory(target, entry.to);
    else await other.writeFile(target, entry.to, await source.readFile(place, entry.from), { create: true, overwrite: false });
  }
}

function cleanPath(path: string): string {
  return path.replace(/\/+$/, '') || '/';
}

function joinPath(folder: string, name: string): string {
  return folder === '/' ? `/${name}` : `${folder}/${name}`;
}

function isInside(parent: string, candidate: string): boolean {
  return candidate === parent || (parent === '/' ? candidate.startsWith('/') : candidate.startsWith(`${parent}/`));
}

export const isSamePlace = (one: AnyPlace, other: AnyPlace): boolean => JSON.stringify(one) === JSON.stringify(other);

/** Cauldron's engine has requests for files. They also work in containers that do not run, and in volumes. */
class EngineFiles implements PlaceFiles {
  readonly #files: CauldronClient['files'];

  constructor(files: CauldronClient['files']) {
    this.#files = files;
  }

  async stat(place: AnyPlace, path: string): Promise<FileStat> {
    const [folder, name] = split(path);
    const entries = await this.#list(place, folder);
    if (!name) return { kind: 'directory', symlink: false, ctime: 0, mtime: 0, size: 0 };
    const entry = entries.find((entry) => entry.name === name);
    if (!entry) throw new ContainerFileError('FileNotFound', path);
    return { ...kindOf(entry), ctime: entry.modified, mtime: entry.modified, size: entry.size };
  }

  async readDirectory(place: AnyPlace, path: string): Promise<DirEntry[]> {
    return (await this.#list(place, path)).map((entry) => ({ name: entry.name, ...kindOf(entry), size: entry.size, modified: entry.modified }));
  }

  readFile(place: AnyPlace, path: string): Promise<Uint8Array> {
    return explained(this.#files.read(place, path));
  }

  readStream(place: AnyPlace, path: string): Promise<ReadableStream<Uint8Array>> {
    return explained(this.#files.stream(place, path));
  }

  async writeFile(place: AnyPlace, path: string, content: Uint8Array, { create, overwrite }: { create: boolean; overwrite: boolean }): Promise<void> {
    if (!create || !overwrite) {
      const isThere = await this.#isThere(place, path);
      if (isThere && !overwrite) throw new ContainerFileError('FileExists', path);
      if (!isThere && !create) throw new ContainerFileError('FileNotFound', path);
    }
    await this.writeStream(place, path, content);
  }

  async writeStream(place: AnyPlace, path: string, content: Uint8Array | ReadableStream<Uint8Array>): Promise<void> {
    try {
      await this.#files.write(place, path, content);
    } catch (error) {
      // The answer to an upload has no status.
      if (!(await this.#isThere(place, split(path)[0]))) throw new ContainerFileError('FileNotFound', path);
      throw explain(error);
    }
  }

  async createDirectory(place: AnyPlace, path: string): Promise<void> {
    if (await this.#isThere(place, path)) throw new ContainerFileError('FileExists', path);
    await explained(this.#files.createFolder(place, path));
  }

  async delete(place: AnyPlace, path: string, { recursive }: { recursive: boolean }): Promise<void> {
    const { kind, symlink } = await this.stat(place, path);
    const isFolder = kind === 'directory' && !symlink;
    if (isFolder && !recursive && (await this.#list(place, path)).length > 0) throw new ContainerFileError('Unavailable', `${path} is not empty`);
    // The name can refer to a different entry by the time the request reaches the machine.
    await explained(this.#files.remove(place, path, { checkMounts: true }));
  }

  rename(place: AnyPlace, from: string, to: string, { overwrite }: { overwrite: boolean }): Promise<void> {
    return explained(this.#files.move(place, from, to, { overwrite }));
  }

  copy(place: AnyPlace, from: string, target: AnyPlace, to: string, options?: Transfer): Promise<void> {
    return explained(this.#files.copy(place, from, target, to, options));
  }

  #list(place: AnyPlace, path: string): Promise<FileEntry[]> {
    return explained(this.#files.list(place, path));
  }

  #isThere(place: AnyPlace, path: string): Promise<boolean> {
    return this.stat(place, path).then(
      () => true,
      (error) => {
        if (error instanceof ContainerFileError && error.code === 'FileNotFound') return false;
        throw error;
      },
    );
  }
}

/**
 * Returns a function that knows what to use for a place. A real Docker has no requests for files, so programs in
 * the container do the work there. That needs a container that runs.
 */
export function filesThrough(connection: Connection): (place: AnyPlace) => Promise<PlaceFiles> {
  const client = new CauldronClient(connection);
  const engine = new EngineFiles(client.files);
  const programs = new ExecContainerFiles(new DockerClient(connection));
  let engineHasFiles: boolean | undefined;
  return async (place) => {
    engineHasFiles ??= await hasFiles(client, place);
    if (engineHasFiles) return engine;
    if (!('container' in place)) throw new ContainerFileError('Unavailable', 'This engine cannot open the files of a volume. Open them in a container that uses it');
    return programs;
  };
}

async function hasFiles(client: CauldronClient, place: AnyPlace): Promise<boolean> {
  try {
    await client.files.list(place, '/');
    return true;
  } catch (error) {
    // The root folder is always there. So 404 means that nobody knows the container, or the request.
    const isUnknown = error instanceof ApiError && error.status === 404 && !/^no such (container|volume)/i.test(error.message);
    if (isUnknown || (error instanceof ApiError && error.status === 501)) return false;
    throw explain(error);
  }
}

function kindOf({ type, targetType }: FileEntry): { kind: EntryKind; symlink: boolean } {
  const end = type === 'symlink' ? targetType : type;
  return { kind: end === 'file' || end === 'directory' ? end : 'unknown', symlink: type === 'symlink' };
}

/** `/a/b` is `b` in the folder `/a`. The root folder has no name. */
function split(path: string): [folder: string, name: string] {
  const at = path.lastIndexOf('/');
  return [path.slice(0, at) || '/', path.slice(at + 1)];
}

function explained<T>(answer: Promise<T>): Promise<T> {
  return answer.catch((error) => {
    throw explain(error);
  });
}

function explain(error: unknown): ContainerFileError {
  const message = messageOf(error);
  if (!(error instanceof ApiError)) return new ContainerFileError('Unavailable', message);
  if (error.status === 404) return new ContainerFileError('FileNotFound', message);
  if (error.status === 403) return new ContainerFileError('NoPermissions', message);
  if (error.status === 409 && message.startsWith('There is already')) return new ContainerFileError('FileExists', message);
  if (error.status === 409 && message.startsWith('/')) {
    if (message.endsWith(' is a folder')) return new ContainerFileError('FileIsADirectory', message);
    if (message.endsWith(' is not a folder')) return new ContainerFileError('FileNotADirectory', message);
  }
  return new ContainerFileError('Unavailable', message);
}

// Custom exit codes returned by the POSIX shell helpers below.
const EXIT_NO_PERMS = 13;
const EXIT_EXISTS = 17;
const EXIT_NOT_DIR = 20;
const EXIT_IS_DIR = 21;
const EXIT_NOT_FOUND = 44;

const decoder = new TextDecoder();

/**
 * Files through `docker exec` and a POSIX shell. Works on minimal images (Alpine/BusyBox) as well as
 * Debian/Ubuntu, but not in volumes.
 */
export class ExecContainerFiles implements PlaceFiles {
  readonly #docker: DockerClient;

  constructor(docker: DockerClient) {
    this.#docker = docker;
  }

  async stat(place: AnyPlace, path: string): Promise<FileStat> {
    const script = [
      'p=$1',
      `if [ ! -e "$p" ] && [ ! -L "$p" ]; then exit ${EXIT_NOT_FOUND}; fi`,
      'if [ -d "$p" ]; then t=d; elif [ -f "$p" ]; then t=f; else t=u; fi',
      'if [ -L "$p" ]; then l=1; else l=0; fi',
      's=$(stat -L -c "%s %Y" -- "$p" 2>/dev/null || stat -c "%s %Y" -- "$p" 2>/dev/null || echo "0 0")',
      'printf "%s %s %s\\n" "$t" "$l" "$s"',
    ].join('\n');
    const { code, stdout, stderr } = await this.#exec(place, ['sh', '-c', script, '--', normalizePath(path)]);
    checkExit(code, path, stderr);
    const [typeChar = 'u', linkChar = '0', sizeText = '0', mtimeText = '0'] = decoder.decode(stdout).trim().split(/\s+/);
    const mtime = Number(mtimeText) * 1000 || 0;
    return {
      kind: parseKind(typeChar),
      symlink: linkChar === '1',
      ctime: mtime,
      mtime,
      size: Number(sizeText) || 0,
    };
  }

  async readDirectory(place: AnyPlace, path: string): Promise<DirEntry[]> {
    const script = [
      'p=$1',
      `if [ ! -e "$p" ]; then exit ${EXIT_NOT_FOUND}; fi`,
      `if [ ! -d "$p" ]; then exit ${EXIT_NOT_DIR}; fi`,
      `cd -- "$p" 2>/dev/null || exit ${EXIT_NO_PERMS}`,
      'for f in * .[!.]* ..?*; do',
      '  [ -e "$f" ] || [ -L "$f" ] || continue',
      '  if [ -d "$f" ]; then t=d; elif [ -f "$f" ]; then t=f; else t=u; fi',
      '  if [ -L "$f" ]; then l=1; else l=0; fi',
      '  printf "%s%s\\0%s\\0" "$t" "$l" "$f"',
      'done',
    ].join('\n');
    const { code, stdout, stderr } = await this.#exec(place, ['sh', '-c', script, '--', normalizePath(path)]);
    checkExit(code, path, stderr);
    const entries: DirEntry[] = [];
    const parts = splitNull(stdout);
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const meta = decoder.decode(parts[i]);
      const name = decoder.decode(parts[i + 1]);
      if (!name) continue;
      entries.push({ name, kind: parseKind(meta[0] ?? 'u'), symlink: meta[1] === '1' });
    }
    return entries;
  }

  async readFile(place: AnyPlace, path: string): Promise<Uint8Array> {
    const script = [
      'p=$1',
      `if [ ! -e "$p" ]; then exit ${EXIT_NOT_FOUND}; fi`,
      `if [ -d "$p" ]; then exit ${EXIT_IS_DIR}; fi`,
      'exec cat -- "$p"',
    ].join('\n');
    const { code, stdout, stderr } = await this.#exec(place, ['sh', '-c', script, '--', normalizePath(path)]);
    checkExit(code, path, stderr);
    return stdout;
  }

  // One of these programs takes and gives a whole file.
  async readStream(place: AnyPlace, path: string): Promise<ReadableStream<Uint8Array>> {
    return new Blob([(await this.readFile(place, path)) as Uint8Array<ArrayBuffer>]).stream();
  }

  async writeStream(place: AnyPlace, path: string, content: ReadableStream<Uint8Array>): Promise<void> {
    const bytes = await new Response(content as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer();
    await this.writeFile(place, path, new Uint8Array(bytes), { create: true, overwrite: true });
  }

  async writeFile(place: AnyPlace, path: string, content: Uint8Array, { create, overwrite }: { create: boolean; overwrite: boolean }): Promise<void> {
    const normalized = normalizePath(path);
    const writeStep = content.byteLength === 0 ? ': > "$p"' : 'exec cat > "$p"';
    const script = [
      'p=$1',
      `if [ -d "$p" ]; then exit ${EXIT_IS_DIR}; fi`,
      'if [ -e "$p" ] || [ -L "$p" ]; then',
      overwrite ? '  :' : `  exit ${EXIT_EXISTS}`,
      'else',
      create ? '  parent=$(dirname -- "$p"); [ -d "$parent" ] || exit ' + EXIT_NOT_FOUND : `  exit ${EXIT_NOT_FOUND}`,
      'fi',
      writeStep,
    ].join('\n');
    const { code, stderr } = await this.#exec(place, ['sh', '-c', script, '--', normalized], content.byteLength === 0 ? undefined : content);
    checkExit(code, normalized, stderr);
  }

  async createDirectory(place: AnyPlace, path: string): Promise<void> {
    const normalized = normalizePath(path);
    const script = [
      'p=$1',
      `if [ -e "$p" ] || [ -L "$p" ]; then exit ${EXIT_EXISTS}; fi`,
      `parent=$(dirname -- "$p"); [ -d "$parent" ] || exit ${EXIT_NOT_FOUND}`,
      'mkdir -- "$p"',
    ].join('\n');
    const { code, stderr } = await this.#exec(place, ['sh', '-c', script, '--', normalized]);
    checkExit(code, normalized, stderr);
  }

  async delete(place: AnyPlace, path: string, { recursive }: { recursive: boolean }): Promise<void> {
    const normalized = normalizePath(path);
    const script = [
      'p=$1',
      `if [ ! -e "$p" ] && [ ! -L "$p" ]; then exit ${EXIT_NOT_FOUND}; fi`,
      recursive ? 'rm -rf -- "$p"' : 'if [ -d "$p" ]; then rmdir -- "$p"; else rm -f -- "$p"; fi',
    ].join('\n');
    const { code, stderr } = await this.#exec(place, ['sh', '-c', script, '--', normalized]);
    checkExit(code, normalized, stderr);
  }

  async rename(place: AnyPlace, from: string, to: string, { overwrite }: { overwrite: boolean }): Promise<void> {
    const source = normalizePath(from);
    const target = normalizePath(to);
    if (target.startsWith(source + '/')) throw new ContainerFileError('Unavailable', 'A folder cannot be moved into itself.');
    // A shell mv given a directory would overwrite a child inside it instead.
    const script = [
      'src=$1; dst=$2',
      `if [ ! -e "$src" ] && [ ! -L "$src" ]; then exit ${EXIT_NOT_FOUND}; fi`,
      overwrite
        ? `if [ -d "$dst" ]; then exit ${EXIT_IS_DIR}; fi`
        : `if [ -e "$dst" ] || [ -L "$dst" ]; then exit ${EXIT_EXISTS}; fi`,
      'mv -f -- "$src" "$dst"',
    ].join('\n');
    const { code, stderr } = await this.#exec(place, ['sh', '-c', script, '--', source, target]);
    if (code === EXIT_IS_DIR) throw new ContainerFileError('Unavailable', 'Docker cannot safely replace a folder. Choose a new name.');
    checkExit(code, `${source} -> ${target}`, stderr);
  }

  async #exec(place: AnyPlace, cmd: string[], stdin?: Uint8Array): Promise<{ code: number; stdout: Uint8Array; stderr: string }> {
    if (!('container' in place)) throw new Error('This only works in containers');
    let execId: string;
    try {
      const created = await this.#docker.exec.create(place.container, {
        Cmd: cmd,
        AttachStdin: stdin !== undefined,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
      });
      execId = created.Id;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) throw new ContainerFileError('FileNotFound', error.message);
      if (error instanceof ApiError && error.status === 409) throw new ContainerFileError('Unavailable', error.message);
      throw new ContainerFileError('Unavailable', error instanceof Error ? error.message : String(error));
    }

    const session = await this.#docker.exec.start(execId, { tty: false });
    const stdoutChunks: Uint8Array[] = [];
    const stderrChunks: Uint8Array[] = [];

    const reading = (async () => {
      for await (const chunk of session.output) {
        if (chunk.stream === 'stderr') stderrChunks.push(chunk.data);
        else stdoutChunks.push(chunk.data);
      }
    })();

    if (stdin !== undefined) {
      // Write in parallel with reading so large writes cannot deadlock; ignore errors if the command exited early.
      const writer = session.input.getWriter();
      await writer.write(stdin).then(() => writer.close()).catch(() => {});
    } else {
      await session.input.close().catch(() => {});
    }

    await reading;
    const { ExitCode } = await this.#docker.exec.inspect(execId);
    return {
      code: ExitCode ?? 1,
      stdout: concatBytes(stdoutChunks),
      stderr: decoder.decode(concatBytes(stderrChunks)).trim(),
    };
  }
}

function normalizePath(path: string): string {
  if (!path || !path.startsWith('/')) return `/${path}`;
  return path;
}

function parseKind(char: string): EntryKind {
  if (char === 'd') return 'directory';
  if (char === 'f') return 'file';
  return 'unknown';
}

function checkExit(code: number, target: string, stderr: string): void {
  if (code === 0) return;
  const detail = stderr || target;
  switch (code) {
    case EXIT_NOT_FOUND:
      throw new ContainerFileError('FileNotFound', detail);
    case EXIT_EXISTS:
      throw new ContainerFileError('FileExists', detail);
    case EXIT_IS_DIR:
      throw new ContainerFileError('FileIsADirectory', detail);
    case EXIT_NOT_DIR:
      throw new ContainerFileError('FileNotADirectory', detail);
    case EXIT_NO_PERMS:
      throw new ContainerFileError('NoPermissions', detail);
    default:
      if (/permission denied/i.test(stderr)) throw new ContainerFileError('NoPermissions', detail);
      if (/no such file/i.test(stderr)) throw new ContainerFileError('FileNotFound', detail);
      throw new ContainerFileError('Unavailable', detail || `Command failed with exit code ${code}`);
  }
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function splitNull(bytes: Uint8Array): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let start = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 0) {
      parts.push(bytes.subarray(start, i));
      start = i + 1;
    }
  }
  if (start < bytes.byteLength) parts.push(bytes.subarray(start));
  return parts;
}
