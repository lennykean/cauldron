import { ApiError, PullTracker, type CreateContainerOptions, type DockerClient, type PortBinding, type PullProgress } from '@cauldron/api-client';

/** What the user typed. Everything except the image can be empty. */
export interface RunInput {
  image: string;
  name: string;
  ports: string;
  env: string;
  command: string;
}

/** Creates a container, and pulls the image first if it is missing. */
export async function createContainer(docker: DockerClient, input: RunInput, onPull: (progress: PullProgress) => void, signal: AbortSignal, more: Partial<CreateContainerOptions> = {}): Promise<{ id: string; warnings: string[] }> {
  const image = input.image.trim();
  const options: { name?: string } & CreateContainerOptions = {
    name: input.name.trim() || undefined,
    Image: image,
    Cmd: splitCommand(input.command),
    Env: input.env.split('\n').map((line) => line.trim()).filter(Boolean),
    HostConfig: { PortBindings: parsePorts(input.ports) },
    ...more,
  };
  const { Id, Warnings } = await docker.containers.create({ ...options, signal }).catch(async (error) => {
    if (!(error instanceof ApiError && error.status === 404)) throw error;
    await pullImage(docker, image, onPull, signal);
    return docker.containers.create({ ...options, signal });
  });
  return { id: Id, warnings: Warnings ?? [] };
}

/** Does the same as `docker run -d`. */
export async function runImage(docker: DockerClient, input: RunInput, onPull: (progress: PullProgress) => void, signal: AbortSignal): Promise<{ id: string; name: string; warnings: string[] }> {
  const { id, warnings } = await createContainer(docker, input, onPull, signal);
  await docker.containers.start(id);
  const { Name } = await docker.containers.inspect(id);
  return { id, name: Name.slice(1), warnings };
}

export async function pullImage(docker: DockerClient, image: string, onPull: (progress: PullProgress) => void, signal: AbortSignal): Promise<void> {
  const tracker = new PullTracker();
  onPull({ layers: 0, finished: 0, fraction: 0 });
  for await (const message of await docker.images.pull(image, { signal })) onPull(tracker.add(message));
}

/** Understands the same as the option `-p`, several of them separated by spaces or commas. */
export function parsePorts(text: string): Record<string, PortBinding[]> {
  const bindings: Record<string, PortBinding[]> = {};
  for (const part of text.split(/[\s,]+/).filter(Boolean)) {
    const [, HostIp = '127.0.0.1', HostPort = '', port, protocol = 'tcp'] = /^(?:(?:(\d+(?:\.\d+){3}):)?(\d*):)?(\d+)(?:\/(tcp|udp|sctp))?$/.exec(part) ?? [];
    if (!port) throw new Error(`"${part}" is not a port. Ports look like 8080:80`);
    (bindings[`${port}/${protocol}`] ??= []).push({ HostIp, HostPort });
  }
  return bindings;
}

/** Splits a command into words as a shell does. Unlike there, the value of a variable always stays one word. */
export function splitCommand(text: string, valueOf?: (name: string) => string): string[] {
  const words: string[] = [];
  // Undefined between two words, because '' is a word too.
  let word: string | undefined;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (valueOf && char === '$' && quote !== "'") {
      const [all, inBraces, plain] = /^\$(?:\{([a-z_]\w*)\}|([a-z_]\w*))/i.exec(text.slice(i)) ?? [];
      if (all) {
        word = (word ?? '') + valueOf((inBraces ?? plain)!);
        i += all.length - 1;
        continue;
      }
    }
    if (quote) {
      // Between double quotes, a backslash only means something before these characters.
      if (quote === '"' && char === '\\' && /["\\$`]/.test(text[i + 1] ?? '')) word = (word ?? '') + text[++i];
      else if (char === quote) quote = '';
      else word = (word ?? '') + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= '';
    } else if (/\s/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else {
      word = (word ?? '') + (char === '\\' ? (text[++i] ?? '') : char);
    }
  }
  if (quote) throw new Error(`The command has a ${quote} that does not end`);
  if (word !== undefined) words.push(word);
  return words;
}
