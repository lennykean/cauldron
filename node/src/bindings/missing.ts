// What a binding looks like whose work nobody has done yet: it loads, and says so as soon as somebody uses it.

import { description } from '../environment.ts';

const fail = (what: string) => (): never => {
  throw new Error(`${what} is not part of the Node of Cauldron yet`);
};

/** Bindings that `process.binding` does not know, so the description has nothing about them. */
const MORE: Record<string, Record<string, string>> = {
  internal_only_v8: { queryObjects: 'function' },
  sqlite: { DatabaseSync: 'class', StatementSync: 'class', Session: 'class', backup: 'function', constants: 'object' },
  ipc_serdes: { serialize: 'function', deserialize: 'function' },
};

export function makeMissing(name: string): Record<string, unknown> {
  const shape = (description.shapes as Record<string, Record<string, string>>)[name] ?? MORE[name];
  if (!shape) throw new Error(`No such binding: ${name}`);
  const constants = (description.bindings as Record<string, Record<string, unknown>>)[name] ?? {};
  return Object.fromEntries(Object.entries(shape).map(([member, kind]) => {
    const what = `${name}.${member}`;
    if (member in constants) return [member, constants[member]];
    if (kind.startsWith('class') || (kind === 'function' && /^[A-Z]/.test(member))) {
      // `lib/` adds methods to some of these when it loads.
      return [member, class { constructor() { fail(what)(); } }];
    }
    return [member, kind === 'function' ? fail(what) : kind === 'number' ? 0 : {}];
  }));
}
