// Errors of syntax. The engine does not tell where they are in code that goes through `eval`, so acorn, which Node
// brings along, has to look again.

import { environment } from './environment.ts';
import type { Place } from './bindings/errors.ts';

interface Acorn {
  parse(code: string, options: object): unknown;
}

const acorn = (): Acorn => environment.requireBuiltin('internal/deps/acorn/acorn/dist/acorn');

/** Finds the first error, or nothing if acorn has no objection. */
export function findSyntaxError(code: string, file: string, isModule: boolean): Place | undefined {
  try {
    acorn().parse(code, {
      ecmaVersion: 'latest',
      sourceType: isModule ? 'module' : 'script',
      allowReturnOutsideFunction: !isModule,
      allowHashBang: true,
    });
    return undefined;
  } catch (error) {
    const { loc, pos } = error as { loc?: { line: number; column: number }; pos?: number };
    if (!loc) return undefined;
    const text = code.split(/\r?\n/)[loc.line - 1] ?? '';
    const length = /^[\w$]+/.exec(code.slice(pos))?.[0].length ?? 1;
    return { file, line: loc.line, column: loc.column, length, text };
  }
}

/** Would this be valid as a module? */
export const isValidModule = (code: string): boolean => !findSyntaxError(code, '', true);

export interface Declarations {
  functions: Set<string>;
  /** Those with `let`, `const` and `class`, and in strict code also those with `var`. */
  variables: Set<string>;
  isStrict: boolean;
}

/** What a script declares outside of all functions and blocks. */
export function declarations(code: string): Declarations {
  const [functions, variables] = [new Set<string>(), new Set<string>()];
  const found = { functions, variables, isStrict: false };
  // Parsing takes much longer than looking whether it is worth it.
  if (!/\b(?:let|const|class|function|using)\b|use strict/.test(code)) return found;
  let program: any;
  try {
    program = acorn().parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
  } catch {
    // The engine will say what is wrong.
    return found;
  }
  for (const statement of program.body) {
    if (statement.directive === 'use strict') found.isStrict = true;
    else if (statement.type === 'FunctionDeclaration') functions.add(statement.id.name);
    else if (statement.type === 'ClassDeclaration') variables.add(statement.id.name);
    else if (statement.type === 'VariableDeclaration' && (statement.kind !== 'var' || found.isStrict)) {
      for (const { id } of statement.declarations) addNames(id, variables);
    }
  }
  return found;
}

/** The names in a pattern such as `{ a, b: [c, ...d] }`. */
function addNames(pattern: any, names: Set<string>): void {
  if (!pattern) return;
  if (pattern.type === 'Identifier') names.add(pattern.name);
  else if (pattern.type === 'ObjectPattern') for (const property of pattern.properties) addNames(property.value ?? property.argument, names);
  else if (pattern.type === 'ArrayPattern') for (const element of pattern.elements) addNames(element, names);
  else if (pattern.type === 'AssignmentPattern') addNames(pattern.left, names);
  else if (pattern.type === 'RestElement') addNames(pattern.argument, names);
}
