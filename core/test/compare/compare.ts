/** Finds the differences between two recordings. */

import type { Recording } from './scenario.ts';

export interface Difference {
  /** For example `plain, created: details` and `HostConfig.Dns`. */
  answer: string;
  field: string;
  docker: string;
  wci: string;
}

/** What is different in every run and on every PC, such as IDs, times and addresses. */
const variable: [RegExp, string][] = [
  [/\b[0-9a-f]{64}\b/g, '<id>'],
  [/^[0-9a-f]{12}$/g, '<short id>'],
  [/\b\d{4}-\d\d-\d\dT[\d:]+(\.\d+)?Z/g, '<time>'],
  [/\b(172\.\d+|192\.168)\.\d+\.\d+\b/g, '<address>'],
  [/\b([0-9a-f]{2}:){5}[0-9a-f]{2}\b/g, '<mac>'],
  [/(Up|Exited \(\d+\)) (\d+ seconds?|Less than a second)/g, '$1 <a while>'],
];

/** Fields with numbers or texts that vary. Only their type is compared. */
const varying = /(^|\.)(Pid|Created|time|timeNano|PublicPort|HostPort|execDuration)$/;

function describe(value: unknown, field: string, prefix: string): string {
  if (value === undefined) return '(missing)';
  if (value === null) return 'null';
  if (Array.isArray(value)) return '[]';
  if (typeof value === 'object') return '{}';
  if (varying.test(field) && value !== '') return `<${typeof value}>`;
  if (typeof value !== 'string') return String(value);
  const text = value.replaceAll(prefix, '');
  return JSON.stringify(variable.reduce((text, [pattern, name]) => text.replace(pattern, name), text));
}

/** Turns an answer into a list of fields. Names of our own objects become the same on both sides. */
function flatten(value: unknown, prefix: string): Map<string, string> {
  const fields = new Map<string, string>();
  const visit = (value: unknown, field: string) => {
    const children = value && typeof value === 'object' ? Object.entries(value) : [];
    // Lists and objects only count themselves if they are empty. Otherwise their contents do.
    if (children.length === 0) return void fields.set(field, describe(value, field, prefix));
    for (const [key, child] of children) {
      const name = key.replaceAll(prefix, '').replace(/^[0-9a-f]{64}$/, '<id>');
      visit(child, field ? `${field}.${name}` : name);
    }
  };
  visit(value, '');
  return fields;
}

export function compare(docker: Recording, wci: Recording, prefix: string): { differences: Difference[]; same: number } {
  const differences: Difference[] = [];
  let same = 0;
  for (const part of ['answers', 'events', 'order', 'statuses'] as const) {
    for (const answer of new Set([...Object.keys(docker[part]), ...Object.keys(wci[part])])) {
      const [ours, theirs] = [flatten(wci[part][answer], prefix), flatten(docker[part][answer], prefix)];
      for (const field of new Set([...theirs.keys(), ...ours.keys()])) {
        const [a, b] = [theirs.get(field) ?? '(missing)', ours.get(field) ?? '(missing)'];
        if (a === b) same++;
        else differences.push({ answer: part === 'order' ? `${answer}: order of events` : answer, field, docker: a, wci: b });
      }
    }
  }
  return { differences, same };
}
