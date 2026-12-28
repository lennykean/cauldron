// `internalBinding('builtins')`: Node's own JavaScript. node_builtins.cc.

import library from 'library';
import { description, environment } from '../environment.ts';
import { compileFunction } from '../stacks.ts';

/** The arguments that a module of `lib/` gets, by its place. */
function parametersOf(id: string): string[] {
  if (id.startsWith('internal/per_context/')) return ['exports', 'primordials', 'privateSymbols', 'perIsolateSymbols'];
  if (id === 'internal/bootstrap/realm') return ['process', 'getLinkedBinding', 'getInternalBinding', 'primordials'];
  if (id.startsWith('internal/bootstrap/') || id.startsWith('internal/main/')) {
    return ['process', 'require', 'internalBinding', 'primordials'];
  }
  return ['exports', 'require', 'module', 'process', 'internalBinding', 'primordials'];
}

export function compileBuiltin(id: string): Function {
  const source = library[id];
  if (source === undefined) throw new Error(`No such built-in module: ${id}`);
  return compileFunction(source, `node:${id}`, parametersOf(id));
}

export const makeBuiltins = () => ({
  natives: library,
  builtinCategories: { cannotBeRequired: [], canBeRequired: description.builtins },
  builtinIds: description.builtins,
  config: JSON.stringify(description.config),
  getCacheUsage: () => ({ compiledWithCache: [], compiledWithoutCache: [], compiledInSnapshot: [] }),
  compileFunction: compileBuiltin,
  // Whether Node was built well. It asks when it starts.
  hasCachedBuiltins: () => true,
  setInternalLoaders(internalBinding: typeof environment.internalBinding, requireBuiltin: typeof environment.requireBuiltin) {
    environment.internalBinding = internalBinding;
    environment.requireBuiltin = requireBuiltin;
  },
  importBuiltinSourceTextModule() {
    throw new Error('This Node has no built-in ES modules');
  },
});
