// Where somebody is in a Compose file, and what can stand there: the schema of the Compose specification says it.
// It only looks at spaces, dashes and keys, because nobody has a complete file while they write it.

import specification from '../schema/compose-spec.json' with { type: 'json' };

export interface Schema {
  $ref?: string;
  type?: string | string[];
  description?: string;
  enum?: string[];
  properties?: Record<string, Schema>;
  patternProperties?: Record<string, Schema>;
  additionalProperties?: Schema | boolean;
  items?: Schema;
  allOf?: Schema[];
  anyOf?: Schema[];
  oneOf?: Schema[];
}

/** Steps from the outside in: `services`, `web`, `ports`. An item of a list is a `-`. */
export type Path = string[];

interface Line {
  /** The columns of the dashes in front. */
  dashes: number[];
  /** Where the key or the value begins. */
  column: number;
  key: string | undefined;
}

export function readLine(text: string): Line {
  const [, spaces = '', dashes = '', , key] = /^( *)((?:-(?: +|$))*)(?:(["']?)([\w.-]+)\3:(?=\s|$))?/.exec(text)!;
  return { dashes: [...dashes.matchAll(/-/g)].map(({ index }) => spaces.length + index), column: spaces.length + dashes.length, key };
}

const isNothing = (text: string) => /^\s*(#|$)/.test(text);

/** Where the entry in this line is. Its own key is not in it. */
export function pathAt(lines: string[], line: number): Path {
  const path: Path = [];
  let edge = Infinity;
  for (let i = line; i >= 0; i--) {
    if (i < line && isNothing(lines[i]!)) continue;
    const { dashes, column, key } = readLine(lines[i]!);
    if (i === line) edge = column;
    // The items of a list can begin as far left as its key.
    else if (key && (column < edge || (column === edge && path[0] === '-'))) {
      path.unshift(key);
      edge = column;
    }
    for (const dash of dashes.reverse()) {
      if (dash >= edge) continue;
      path.unshift('-');
      edge = dash;
    }
  }
  return path;
}

/** The other keys at the same place. */
export function keysNextTo(lines: string[], line: number): Set<string> {
  const keys = new Set<string>();
  const { column: wanted, dashes: own } = readLine(lines[line]!);
  for (const step of [-1, 1]) {
    // A dash begins another item, with keys of its own.
    let isOver = step === -1 && own.length > 0;
    for (let i = line + step; !isOver && i >= 0 && i < lines.length; i += step) {
      if (isNothing(lines[i]!)) continue;
      const { dashes, column, key } = readLine(lines[i]!);
      isOver = column < wanted || (step === 1 && column === wanted && dashes.length > 0);
      if (!isOver && column === wanted && key) keys.add(key);
      isOver ||= column === wanted && dashes.length > 0;
    }
  }
  return keys;
}

/** The keys directly below one at the left edge: for `services`, all services. */
export function namesIn(lines: string[], section: string): string[] {
  const start = lines.findIndex((text) => text.startsWith(`${section}:`)) + 1;
  if (start === 0) return [];
  const length = lines.slice(start).findIndex((text) => /^[^\s#]/.test(text));
  const inside = lines.slice(start, length < 0 ? undefined : start + length).map(readLine).filter(({ key }) => key);
  const first = Math.min(...inside.map(({ column }) => column));
  return inside.filter(({ column }) => column === first).map(({ key }) => key!);
}

const root = specification as unknown as Schema & { $defs: Record<string, Schema> };

/** A schema with everything that it refers to. */
export function* variantsOf(schema: Schema): Generator<Schema> {
  yield schema;
  const { $ref, allOf = [], anyOf = [], oneOf = [] } = schema;
  if ($ref) yield* variantsOf(root.$defs[$ref.replace('#/$defs/', '')]!);
  for (const next of [...allOf, ...anyOf, ...oneOf]) yield* variantsOf(next);
}

/** Everything that may be there. */
export function schemasAt(path: Path): Schema[] {
  let schemas = [...variantsOf(root)];
  for (const step of path) schemas = schemas.flatMap((schema) => inside(schema, step)).flatMap((next) => [...variantsOf(next)]);
  return schemas;
}

function inside({ items, properties = {}, patternProperties = {}, additionalProperties }: Schema, step: string): Schema[] {
  if (step === '-') return items ? [items] : [];
  if (properties[step]) return [properties[step]];
  // `x-` is for whatever people need.
  const [pattern] = Object.entries(patternProperties).filter(([pattern]) => pattern !== '^x-' && new RegExp(pattern).test(step));
  if (pattern) return [pattern[1]];
  return typeof additionalProperties === 'object' ? [additionalProperties] : [];
}

export const descriptionOf = (schemas: Schema[]): string | undefined => schemas.find(({ description }) => description)?.description;

/**
 * Where a file writes about a service, counted from 0. The engine only names one place, and a service can be in several
 * files, such as `compose.yaml` and `compose.override.yaml`.
 */
export function placeOfService(lines: readonly string[], name: string): { line: number; column: number } | undefined {
  const start = lines.findIndex((line) => /^services\s*:/.test(line));
  if (start < 0) return undefined;
  const end = lines.findIndex((line, i) => i > start && /^[^\s#]/.test(line));
  const own = lines.slice(start + 1, end < 0 ? undefined : end);
  const indentOf = (line: string) => line.length - line.trimStart().length;
  const column = indentOf(own.find((line) => /^\s+[^\s#]/.test(line)) ?? '');
  const found = own.findIndex((line) => indentOf(line) === column && /^(["']?)([\w.-]+)\1\s*:/.exec(line.trimStart())?.[2] === name);
  return found < 0 ? undefined : { line: start + 1 + found, column };
}
