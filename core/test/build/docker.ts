/** Runs the `docker` command, and reads images that it has saved. */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { readTar, type Entry } from './tar.ts';

export interface Output {
  status: number | null;
  stdout: Buffer;
  stderr: string;
}

export interface SavedImage {
  /** The config file. */
  config: any;
  /** The content of every layer. */
  layers: Entry[][];
}

/** The `docker` command, with some variables of its own. */
export class Docker {
  readonly #env: Record<string, string>;

  constructor(env: Record<string, string> = {}) {
    this.#env = env;
  }

  run(...args: string[]): Promise<Output> {
    return new Promise((resolve, reject) => {
      const child = spawn('docker', args, { env: { ...process.env, ...this.#env }, stdio: ['ignore', 'pipe', 'pipe'] });
      const stdout: Buffer[] = [];
      let stderr = '';
      child.stdout.on('data', (data: Buffer) => stdout.push(data));
      child.stderr.on('data', (data: Buffer) => (stderr += data));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout: Buffer.concat(stdout), stderr }));
    });
  }

  /** Fails if the command fails. */
  async must(...args: string[]): Promise<Buffer> {
    const { status, stdout, stderr } = await this.run(...args);
    if (status !== 0) throw new Error(`docker ${args.join(' ')}: ${stderr}${stdout.subarray(-2000)}`);
    return stdout;
  }

  async save(name: string): Promise<SavedImage> {
    const files = new Map(readTar(await this.must('save', name)).map(({ path, content }) => [path, content]));
    const read = (path: string) => {
      const content = files.get(path);
      if (!content) throw new Error(`${name} has no ${path}`);
      return Buffer.from(content);
    };
    const [{ Config, Layers }] = JSON.parse(read('manifest.json').toString());
    // An image without files has none.
    const layers = ((Layers ?? []) as string[]).map((path) => {
      const content = read(path);
      return readTar(content[0] === 0x1f && content[1] === 0x8b ? gunzipSync(content) : content);
    });
    return { config: JSON.parse(read(Config).toString()), layers };
  }
}

/** One line for each file, such as `drwxr-xr-x 0:0 dir/`. Without times, because they always differ. */
export function describe(entries: Entry[]): string[] {
  const letters = { file: '-', folder: 'd', link: 'l', 'hard link': 'h', pipe: 'p', device: 'c' };
  return entries.map(({ path, type, mode, uid, gid, target, content, attributes }) => {
    const bits = [...'rwxrwxrwx'].map((letter, index) => (mode & (0o400 >> index) ? letter : '-')).join('');
    const special = mode & 0o7000 ? `+${(mode >> 9).toString(8)}` : '';
    const size = type === 'file' ? ` ${content!.length} ${createHash('sha256').update(content!).digest('hex').slice(0, 12)}` : '';
    const more = Object.keys(attributes ?? {}).map((name) => ` ${name}`).join('');
    return `${letters[type]}${bits}${special} ${uid}:${gid} ${path}${type.endsWith('link') ? ` -> ${target}` : ''}${size}${more}`;
  });
}

export interface ImageLines {
  config: any;
  /** Of the layers that this build has made. */
  layers: string[][];
}

/** The last layers of an image, as text. */
export function imageLines({ config, layers }: SavedImage, count: number): ImageLines {
  return { config, layers: layers.slice(layers.length - count).map(describe) };
}

/** What is only in one of the images. Times do not count, and the digests, which depend on them. */
export function differences(real: ImageLines, ours: ImageLines): string[] {
  const found = onlyIn(configLines(real.config), configLines(ours.config)).map((line) => `config ${line}`);
  for (let index = 0; index < Math.max(real.layers.length, ours.layers.length); index++) {
    const [a, b] = [real, ours].map(({ layers }) => (layers[index] ?? []).map(withoutTime));
    found.push(...onlyIn(a!, b!).map((line) => `layer ${index} ${line}`));
  }
  return found;
}

function onlyIn(real: string[], ours: string[]): string[] {
  const only = (these: string[], those: string[], mark: string) => {
    const others = new Set(those);
    return these.filter((line) => !others.has(line)).map((line) => `${mark} ${line}`);
  };
  return [...only(real, ours, '-'), ...only(ours, real, '+')].sort((a, b) => (a.slice(2) < b.slice(2) ? -1 : 1));
}

function configLines({ created: _created, rootfs: _rootfs, history, ...rest }: any): string[] {
  const steps = (history ?? []).map(({ created: _, ...step }: any, index: number) => `history ${index}: ${JSON.stringify(step, sorted)}`);
  return [...JSON.stringify(rest, sorted, 1).split('\n'), ...steps];
}

/** Docker's order of fields means nothing. */
function sorted(_key: string, value: any): any {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort()) : value;
}

/** Logs have the time in their names. */
function withoutTime(line: string): string {
  return line.replace(/\d{4}-\d\d-\d\dT[\d_]+Z\S* \d+ \w+/, 'TIME');
}
