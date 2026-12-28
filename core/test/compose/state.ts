/** What a Docker has for a project, in lines that can be compared with those of another Docker. */

import type { Docker } from './docker.ts';

interface Container {
  Id: string;
  Name: string;
  Created: string;
  Config: { Labels: Record<string, string> };
  HostConfig: { NetworkMode: string; PidMode: string; IpcMode: string; VolumesFrom: string[] | null };
  Mounts: { Type: string; Name?: string; Destination: string }[];
}

interface Network {
  Id: string;
  Name: string;
}

interface Volume {
  Name: string;
}

interface Image {
  RepoTags: string[] | null;
  RootFS: { Layers: unknown };
}

/** An image in a list. Every image has one digest for all platforms, and one for each. */
interface ImageSummary {
  Id: string;
  RepoTags: string[] | null;
  Labels: Record<string, string> | null;
  Manifests?: { ID: string }[];
}

export type State = Map<string, string>;

/** Is different in each container, or belongs to Docker and not to Compose. */
const IGNORED = new RegExp(
  [
    String.raw`^containers/[^/]+/(Id|ResolvConfPath|HostnamePath|HostsPath|LogPath|ExecIDs|GraphDriver|Storage|ImageManifestDescriptor)\b`,
    String.raw`/State/Health/(Log|FailingStreak)`,
    String.raw`/NetworkSettings/(SandboxID|SandboxKey)`,
    String.raw`/(EndpointID|MacAddress|IPAddress|Gateway|IPPrefixLen|IPv6Gateway|GlobalIPv6Address|GlobalIPv6PrefixLen|IPv4Address|IPv6Address)$`,
    String.raw`^networks/[^/]+/(IPAM/Config|Status)\b`,
    String.raw`^images/.*/(Id|RepoDigests|Created|Size|GraphDriver|Metadata|Descriptor|Manifests|Identity)\b`,
  ].join('|'),
);

const HASH = 'com.docker.compose.config-hash';

/** Whether something random is a part of the hash: the name of a one-off container, or the ID of another one. */
function hasRandomHash({ Config, HostConfig }: Container): boolean {
  const others = [HostConfig.NetworkMode, HostConfig.PidMode, HostConfig.IpcMode];
  return 'com.docker.compose.slug' in Config.Labels || (HostConfig.VolumesFrom ?? []).length > 0 || others.some((other) => other.startsWith('container:'));
}

const encode = encodeURIComponent;
const byLabel = (project: string) => encode(JSON.stringify({ label: [`com.docker.compose.project=${project}`] }));

export async function stateOf(docker: Docker, project: string): Promise<State> {
  const filters = byLabel(project);
  const [listed, networks, volumes, images] = await Promise.all([
    docker.get<{ Id: string }[]>(`/containers/json?all=1&filters=${filters}`),
    docker.get<Network[]>(`/networks?filters=${filters}`),
    docker.get<{ Volumes: Volume[] | null }>(`/volumes?filters=${filters}`),
    // Only the ones that are built for the project have its label.
    docker.get<ImageSummary[]>(`/images/json?manifests=1&filters=${filters}`),
  ]);
  const inspected = await Promise.all(listed!.map(({ Id }) => docker.get<Container>(`/containers/${Id}/json`)));
  // One of them can have gone in the meantime.
  const containers = inspected.filter((container) => container !== undefined).sort((a, b) => a.Created.localeCompare(b.Created));
  const details = await Promise.all(networks!.map(({ Id }) => docker.get<Network>(`/networks/${Id}`)));

  const built = await Promise.all(images!.map(({ Id }) => docker.get<Image>(`/images/${Id}/json`)));

  const words = namesOf(containers, networks!, images!);
  const lines: State = new Map();
  const add = (kind: string, name: string, value: unknown) => flatten(`${kind}/${words(name)}`, value, words, lines);
  for (const container of containers) {
    if (hasRandomHash(container)) delete container.Config.Labels[HASH];
    add('containers', container.Name.slice(1), container);
  }
  for (const network of details) if (network) add('networks', network.Name, network);
  for (const volume of volumes!.Volumes ?? []) add('volumes', volume.Name, volume);
  for (const image of built) {
    // Those without a name are old ones.
    if (!image?.RepoTags?.length) continue;
    // Files have the time when they were made.
    image.RootFS.Layers = (image.RootFS.Layers as string[]).length;
    add('images', image.RepoTags.toSorted()[0]!, image);
  }
  return lines;
}

const GONE = /^containers\/[^/]+\/(Image|Config\/Hostname|Config\/Labels\/com\.docker\.compose\.image)$/;

/** Replaces everything random with a description of what it stands for. */
function namesOf(containers: Container[], networks: Network[], images: ImageSummary[]): (text: string) => string {
  const names = new Map<string, string>();
  let runs = 0;
  for (const { Id, Name, Config, Mounts } of containers) {
    const slug = Config.Labels['com.docker.compose.slug'];
    if (slug) names.set(slug, `<run ${++runs}>`).set(slug.slice(0, 12), `<run ${runs}>`);
    const name = slug ? Name.replace(slug.slice(0, 12), `<run ${runs}>`) : Name;
    names.set(Id, `<container ${name}>`).set(Id.slice(0, 12), `<container ${name}>`);
    for (const mount of Mounts) {
      if (mount.Type === 'volume' && /^[0-9a-f]{64}$/.test(mount.Name ?? '') && !names.has(mount.Name!)) names.set(mount.Name!, `<volume ${name} ${mount.Destination}>`);
    }
  }
  for (const { Id, Name } of networks) names.set(Id, `<network ${Name}>`).set(Id.slice(0, 12), `<network ${Name}>`);
  for (const { Id, RepoTags, Labels, Manifests } of images) {
    const name = RepoTags?.toSorted()[0] ?? `old one of ${Labels?.['com.docker.compose.service']}`;
    for (const id of [Id, ...(Manifests ?? []).map(({ ID }) => ID)]) names.set(id.replace('sha256:', ''), `<image ${name}>`);
  }
  return (text) =>
    text
      .replace(/\b[0-9a-f]{12}(?:[0-9a-f]{52})?\b/g, (id) => names.get(id) ?? (id.length === 64 && !text.includes(`sha256:${id}`) ? '<gone>' : id))
      // Docker tries both at the same time.
      .replace(/Bind for (0\.0\.0\.0|::):/g, 'Bind for <any>:')
      .replace(/\b(?!0001-01-01T00:00:00Z)\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)/g, '<time>');
}

function flatten(path: string, value: unknown, words: (text: string) => string, lines: State): void {
  if (IGNORED.test(path)) return;
  if (path.endsWith('/HostPort') && Number(value) >= 32768) return void lines.set(path, '<port>');
  if (path.endsWith('/State/Pid')) return void lines.set(path, value === 0 ? '0' : '<pid>');
  // It says whether something has changed, so both need the same.
  if (path.endsWith(`/Labels/${HASH}`)) return void lines.set(path, String(value));
  if (value !== null && typeof value === 'object') {
    const entries = Array.isArray(value) ? ordered(path, value as unknown[], words).map((item, index) => [String(index), item] as const) : Object.entries(value);
    // Whether there is an empty list, an empty object or nothing makes no difference to anybody.
    for (const [key, item] of entries) flatten(`${path}/${words(key)}`, item, words, lines);
    return;
  }
  if (value === null || value === '') return;
  // A container can still have the image or the network of something that is gone. Its ID is random too.
  const word = words(String(value));
  if (GONE.test(path) && /^(sha256:[0-9a-f]{64}|[0-9a-f]{12})$/.test(word)) return void lines.set(path, '<gone>');
  lines.set(path, words(typeof value === 'string' ? value : JSON.stringify(value)));
}

/** Docker returns some lists in no order. */
function ordered(path: string, list: unknown[], words: (text: string) => string): unknown[] {
  if (!/\/(Mounts|Aliases|DNSNames|Binds|Env|RepoTags)$/.test(path)) return list;
  const key = (item: unknown) => words(JSON.stringify(item));
  return list.toSorted((a, b) => (key(a) < key(b) ? -1 : 1));
}

/** The lines that only one of them has, `-` for the first and `+` for the second. */
export function difference(theirs: State, ours: State): string[] {
  const paths = [...new Set([...theirs.keys(), ...ours.keys()])].sort();
  return paths.flatMap((path) => {
    const [a, b] = [theirs.get(path), ours.get(path)];
    if (a === b) return [];
    return [...(a === undefined ? [] : [`- ${path}: ${a}`]), ...(b === undefined ? [] : [`+ ${path}: ${b}`])];
  });
}
