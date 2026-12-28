// `internalBinding('cjs_lexer')`: guesses what a CommonJS module exports. Node's C++ is a translation of this lexer.

import { parse } from 'cjs-module-lexer/lexer';

export const makeCjsLexer = () => ({
  parse(code?: string): [names: Set<string>, others: string[]] {
    try {
      const { exports, reexports } = parse(code ?? '');
      return [new Set(exports), [...reexports]];
    } catch {
      return [new Set(), []];
    }
  },
});
