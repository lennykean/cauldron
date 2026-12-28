// `import()` and `import.meta` in code that goes through `eval`.
//
// The browser would try to load such modules by itself, and is not allowed to. So the word is replaced by the name of
// a function, which asks Node's own loader. The name has as many letters, so everything stays in its place.

import { findWords } from './lexer.ts';

/** What `import` is called. In code that people write, this name does not occur. */
export const IMPORT = 'ímport';

type Load = (id: symbol, specifier: string, phase: number, attributes: object, referrer: string) => Promise<unknown>;
let load: Load | undefined;
export const setImportCallback = (callback: Load): void => void (load = callback);

const EVALUATION_PHASE = 2;

/** `import` for one script. `id` tells the loader who asks. */
export function makeImport(id: symbol, file: string): (specifier: unknown, options?: unknown) => Promise<unknown> {
  const importModule = async (specifier: unknown, options?: unknown): Promise<unknown> => {
    const name = `${specifier as string}`;
    const attributes = Object.create(null) as Record<string, unknown>;
    if (options !== undefined) {
      if (typeof options !== 'object' || options === null) {
        throw new TypeError('The second argument of import() must be an object');
      }
      Object.assign(attributes, (options as { with?: object }).with);
    }
    return load!(id, name, EVALUATION_PHASE, attributes, file);
  };
  return importModule;
}

/** Replaces `import` in front of parentheses. In modules, this is also there for `import.meta`. */
export function replaceImports(code: string): string {
  if (!/\bimport\s*(?:\/\*[^]*?\*\/\s*)*\(/.test(code)) return code;
  let changed = '';
  let done = 0;
  findWords(code, 'import', (at) => {
    if (!/^\s*(?:\/\*[^]*?\*\/\s*)*\(/.test(code.slice(at + 6, at + 200))) return;
    changed += code.slice(done, at) + IMPORT;
    done = at + 6;
  });
  return done ? changed + code.slice(done) : code;
}

