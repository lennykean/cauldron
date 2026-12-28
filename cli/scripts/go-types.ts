// Writes src/go/types.txt: the fields of the Go structures that Docker's client reads answers into.
// Templates such as `docker inspect --format '{{.State.Health}}'` see these, not the JSON.
//
//   node scripts/go-types.ts PATH-OF-THE-SOURCE-OF-DOCKER-CLI

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const source = process.argv[2];
if (source === undefined) throw new Error('usage: node scripts/go-types.ts PATH');

const MOBY = 'vendor/github.com/moby/moby/api/types';
/** The names of the packages, as the source has them, and their folders. */
const PACKAGES: Record<string, string> = {
  container: `${MOBY}/container`,
  image: `${MOBY}/image`,
  network: `${MOBY}/network`,
  volume: `${MOBY}/volume`,
  mount: `${MOBY}/mount`,
  storage: `${MOBY}/storage`,
  blkiodev: `${MOBY}/blkiodev`,
  registry: `${MOBY}/registry`,
  swarm: `${MOBY}/swarm`,
  system: `${MOBY}/system`,
  events: `${MOBY}/events`,
  ocispec: 'vendor/github.com/opencontainers/image-spec/specs-go/v1',
  dockerspec: 'vendor/github.com/moby/docker-image-spec/specs-go/v1',
  units: 'vendor/github.com/docker/go-units',
};

const ROOTS = [
  'container.InspectResponse',
  'image.InspectResponse',
  'network.Inspect',
  'volume.Volume',
  'system.Info',
  'system.ComponentVersion',
  'events.Message',
];

/** Types that print themselves, or that the program reads in its own way. */
const KNOWN: Record<string, string> = {
  'netip.Addr': 'addr',
  'netip.Prefix': 'prefix',
  'network.HardwareAddr': 'text',
  'network.Port': 'port',
  'network.PortSet': 'map[port]struct{}',
  'time.Time': 'time',
  'timeext.Time': 'time',
  'time.Duration': 'duration',
  'digest.Digest': 'string',
  'os.FileMode': 'int',
  byte: 'int',
  'json.RawMessage': 'any',
  'interface{}': 'any',
  // What only exists in a swarm. Its fields are never there.
  'volume.ClusterVolume': 'any',
  'network.ServiceInfo': 'any',
  'swarm.Info': 'swarm.Info',
  'swarm.ClusterInfo': 'any',
  'image.ManifestSummary': 'any',
};

const NUMBERS = new Set(['int', 'int8', 'int16', 'int32', 'int64', 'uint', 'uint8', 'uint16', 'uint32', 'uint64']);

/** What is behind each `type NAME`, for example `struct {...}` or `string`. */
const definitions = new Map<string, string>();
for (const [name, folder] of Object.entries(PACKAGES)) {
  const path = join(source, folder);
  for (const file of readdirSync(path)) {
    if (!file.endsWith('.go') || file.endsWith('_test.go') || file.endsWith('_windows.go')) continue;
    const text = readFileSync(join(path, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      // Tags have no slashes, so everything behind two of them is a comment.
      .replace(/\/\/.*$/gm, '');
    for (const match of text.matchAll(/^type (\w+)(?:\[[^\]]*\])? =? ?(struct \{[\s\S]*?^\}|struct ?\{\}|[^\n({]+(?:\{\})?)/gm)) {
      definitions.set(`${name}.${match[1]}`, match[2]!.trim());
    }
    for (const group of text.matchAll(/^type \(\n([\s\S]*?)^\)/gm)) {
      for (const match of group[1]!.matchAll(/^\t(\w+) =? ?(struct \{[\s\S]*?^\t\}|[^\n]+)/gm)) {
        definitions.set(`${name}.${match[1]}`, match[2]!.trim());
      }
    }
  }
}

const done = new Map<string, string[]>();

/** The type as src/go/schema.rs knows it. */
function resolve(type: string, from: string): string {
  type = type.trim();
  if (type.startsWith('*')) return `*${resolve(type.slice(1), from)}`;
  const list = /^\[\d*\]/.exec(type);
  if (list !== null) return `[]${resolve(type.slice(list[0].length), from)}`;
  if (type.startsWith('map[')) {
    const end = type.indexOf(']');
    const key = resolve(type.slice(4, end), from);
    return `map[${key}]${resolve(type.slice(end + 1), from)}`;
  }
  if (type === 'string' || type === 'bool' || type === 'any') return type;
  if (NUMBERS.has(type)) return 'int';
  if (type === 'float64' || type === 'float32') return 'float';
  if (type === 'struct{}' || type === 'struct {}') return 'struct{}';
  const name = type.includes('.') ? type : type in KNOWN ? type : `${from}.${type}`;
  const known = KNOWN[name];
  if (known !== undefined && known !== name) return known;
  const definition = definitions.get(name);
  if (definition === undefined) throw new Error(`nothing is known about ${name}`);
  const home = name.split('.')[0]!;
  if (!definition.startsWith('struct')) return resolve(definition, home);
  if (!done.has(name)) {
    done.set(name, []);
    done.set(name, fields(definition, home));
  }
  return name;
}

function fields(definition: string, from: string): string[] {
  const lines: string[] = [];
  for (const line of definition.split('\n').slice(1, -1)) {
    const text = line.trim();
    if (text === '') continue;
    const [, before, tag] = /^([^`]*)(?:`(.*)`)?$/.exec(text)!;
    const words = before!.trim().split(/\s+/);
    if (words.length === 1) {
      // The fields of an embedded structure belong to this one.
      const name = resolve(words[0]!.replace(/^\*/, ''), from);
      lines.push(`@${name.split('.')[1]}`, ...done.get(name)!, '@');
      continue;
    }
    const type = resolve(words.slice(1).join(' '), from);
    const json = /json:"([^"]*)"/.exec(tag ?? '')?.[1]?.split(',') ?? [];
    if (json[0] === '-') continue;
    const optional = json.slice(1).some((option) => option === 'omitempty' || option === 'omitzero');
    for (const name of words[0]!.split(',')) {
      if (!/^[A-Z]/.test(name)) continue;
      const other = json[0] !== undefined && json[0] !== '' && json[0] !== name ? `=${json[0]}` : '';
      lines.push(`${name}${other}${optional ? '?' : ''} ${type}`);
    }
  }
  return lines;
}

for (const root of ROOTS) resolve(root, root.split('.')[0]!);

const text = [
  '# Written by scripts/go-types.ts. A type, and then its fields: the name in Go, the name in JSON',
  '# if it is another one, `?` if an empty value is left out of JSON, and the type. The fields',
  '# between `@NAME` and `@` are those of a structure that is embedded.',
  ...[...done].flatMap(([name, lines]) => ['', name, ...lines.map((line) => `  ${line}`)]),
];
writeFileSync(new URL('../src/go/types.txt', import.meta.url), text.join('\n') + '\n');
console.log(`${done.size} types`);
