// Turns the code of an ES module into the body of a function.
//
// The browser only takes modules from addresses, and loads them when it likes. Node has to load them from its own
// files and sometimes at once (`require` of a module), so they are functions here. Two things are important:
//
// - Everything stays in its place, so that lines and columns in stack traces and source maps are right. Words that
//   are not allowed in a function become spaces, and names that take their place are as long as the words.
// - What a module imports are ordinary constants of the function. This is as fast as the engine's own modules. It is
//   right if the module that exports them has run and never changes them again. In other cases the names are replaced
//   by properties of an object, see `rewrite`.

import { applyEdits, contextEdits, withBodyStarts } from './awaits.ts';
import { environment } from './environment.ts';
import { IMPORT } from './imports.ts';

/** The name for what `export default` exports if it has none. */
export const DEFAULT = 'ídflt';

export interface Request {
  specifier: string;
  attributes: Record<string, string>;
  phase: number;
}

/** A place in the code. */
export interface Range {
  start: number;
  end: number;
}

/** `import { name as local }`, or `import * as local` if there is no name. */
export interface Import extends Range {
  request: number;
  name: string | undefined;
  local: string;
}

/** `export { name } from`, or `export * as` if there is no name. */
export interface Reexport extends Range {
  request: number;
  name: string | undefined;
}

export interface ModuleCode {
  requests: Request[];
  imports: Import[];
  /** The names of variables, by the names that others see. */
  exports: Map<string, string>;
  reexports: Map<string, Reexport>;
  /** The requests of `export * from`. */
  stars: number[];
  /** Does it wait outside of functions? */
  hasAwait: boolean;
  usesImport: boolean;
  /** Variables that a function assigns to, so their values can change after the module has run. */
  mutable: Set<string>;
  /** The body of the function. */
  code: string;
  shifts?: Shifts;
  program: Node;
  edits: Edit[];
}

export interface Edit extends Range {
  text: string;
}

export interface Node extends Range {
  type: string;
  [name: string]: any;
}

const EVALUATION_PHASE = 2;
const Scope = { Function: 2, FieldInit: 512 } as const;

/** What the parser notices on the way, so that nobody has to look through the tree again. */
interface Notes {
  awaits: boolean;
  imports: number[];
  assigned: Set<string>;
}

type Parser = new (options: object, code: string) => { parse(): Node; notes: Notes };
let ModuleParser: Parser | undefined;

/** The names in a pattern such as `{ a, b: [c] }`. */
function namesIn(pattern: Node | null, found: (name: string) => void): void {
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      found(pattern.name);
      break;
    case 'ObjectPattern':
      for (const property of pattern.properties) namesIn(property.type === 'Property' ? property.value : property.argument, found);
      break;
    case 'ArrayPattern':
      for (const element of pattern.elements) namesIn(element, found);
      break;
    case 'AssignmentPattern':
      namesIn(pattern.left, found);
      break;
    case 'RestElement':
      namesIn(pattern.argument, found);
      break;
  }
}

function makeParser(): Parser {
  const { Parser: Base } = environment.requireBuiltin('internal/deps/acorn/acorn/dist/acorn');
  return class extends withBodyStarts(Base) {
    notes: Notes = { awaits: false, imports: [], assigned: new Set() };

    #isInFunction(): boolean {
      return this.scopeStack.some(({ flags }: { flags: number }) => flags & (Scope.Function | Scope.FieldInit));
    }

    finishNode(node: Node, type: string): Node {
      const { notes } = this;
      const assign = (name: string) => void notes.assigned.add(name);
      switch (type) {
        case 'AwaitExpression':
          if (!notes.awaits && !this.#isInFunction()) notes.awaits = true;
          break;
        case 'VariableDeclaration':
          if (node.kind === 'await using' && !this.#isInFunction()) notes.awaits = true;
          break;
        case 'ForOfStatement':
          if (node.await && !this.#isInFunction()) notes.awaits = true;
          if (this.#isInFunction()) namesIn(node.left, assign);
          break;
        case 'ForInStatement':
          if (this.#isInFunction()) namesIn(node.left, assign);
          break;
        case 'AssignmentExpression':
          if (this.#isInFunction()) namesIn(node.left, assign);
          break;
        case 'UpdateExpression':
          if (this.#isInFunction()) namesIn(node.argument, assign);
          break;
        case 'ImportExpression':
          notes.imports.push(node.start);
          break;
        case 'MetaProperty':
          if (node.meta.name === 'import') notes.imports.push(node.start);
          break;
      }
      return super.finishNode(node, type);
    }
  } as unknown as Parser;
}

/** Spaces instead of the text, but the lines stay. */
const blank = (text: string): string => text.replace(/[^\n\r\u2028\u2029]/g, ' ');

/** Puts something shorter at the start of a text, and spaces after it. */
const replaceStart = (text: string, start: string): string => start + blank(text.slice(start.length));

const nameOf = (node: Node): string => (node.type === 'Literal' ? node.value : node.name);

/** Reads a module. Throws what acorn throws if this is not one. `keepsContexts` is for `AsyncLocalStorage`, see awaits.ts. */
export function parseModule(source: string, keepsContexts = false): ModuleCode {
  ModuleParser ??= makeParser();
  const parser = new ModuleParser({ ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true }, source);
  const program = parser.parse();
  const { notes } = parser;
  const requests: Request[] = [];
  const known = new Map<string, number>();
  const request = (node: Node): number => {
    const attributes = Object.create(null) as Record<string, string>;
    for (const { key, value } of node.attributes ?? []) attributes[nameOf(key)] = value.value;
    const specifier = node.source.value as string;
    const id = JSON.stringify([specifier, attributes]);
    if (!known.has(id)) {
      known.set(id, requests.length);
      requests.push(Object.freeze({ __proto__: null, specifier, attributes: Object.freeze(attributes), phase: EVALUATION_PHASE }) as Request);
    }
    return known.get(id)!;
  };
  const module: ModuleCode = {
    requests,
    imports: [],
    exports: new Map(),
    reexports: new Map(),
    stars: [],
    hasAwait: notes.awaits,
    usesImport: notes.imports.length > 0,
    mutable: notes.assigned,
    code: source,
    program,
    edits: [],
  };
  // What is inserted at a place comes before what is replaced there.
  const edits: Edit[] = keepsContexts ? contextEdits(program) : [];
  const inserted = edits.length;
  for (const start of notes.imports) edits.push({ start, end: start + IMPORT.length, text: IMPORT });
  const change = (start: number, end: number, text: string): void => {
    edits.push({ start, end, text: replaceStart(source.slice(start, end), text) });
  };
  for (const node of program.body as Node[]) {
    switch (node.type) {
      case 'ImportDeclaration': {
        const index = request(node);
        for (const { type, local, imported } of node.specifiers) {
          const name = type === 'ImportNamespaceSpecifier' ? undefined : type === 'ImportDefaultSpecifier' ? 'default' : nameOf(imported);
          const { start, end } = imported ?? local;
          module.imports.push({ request: index, name, local: local.name, start, end });
        }
        // A new statement begins here, also if the one before has no semicolon.
        change(node.start, node.end, ';');
        break;
      }
      case 'ExportAllDeclaration': {
        const index = request(node);
        if (node.exported) module.reexports.set(nameOf(node.exported), { request: index, name: undefined, ...rangeOf(node.exported) });
        else module.stars.push(index);
        change(node.start, node.end, ';');
        break;
      }
      case 'ExportNamedDeclaration': {
        const { declaration } = node;
        if (declaration) {
          const add = (name: string) => void module.exports.set(name, name);
          if (declaration.type === 'VariableDeclaration') for (const { id } of declaration.declarations) namesIn(id, add);
          else add(declaration.id.name);
          change(node.start, declaration.start, ';');
          break;
        }
        const index = node.source ? request(node) : -1;
        for (const { local, exported } of node.specifiers) {
          if (node.source) module.reexports.set(nameOf(exported), { request: index, name: nameOf(local), ...rangeOf(local) });
          else module.exports.set(nameOf(exported), local.name);
        }
        change(node.start, node.end, ';');
        break;
      }
      case 'ExportDefaultDeclaration': {
        const { declaration } = node;
        const isDeclaration = /^(?:Function|Class)Declaration$/.test(declaration.type);
        if (isDeclaration && declaration.id) {
          module.exports.set('default', declaration.id.name);
          change(node.start, declaration.start, ';');
        } else if (isDeclaration) {
          module.exports.set('default', DEFAULT);
          // `export default async function*` has room for `;async function* ídflt`.
          const words = declaration.type === 'ClassDeclaration' ? 'class'
            : `${declaration.async ? 'async ' : ''}function${declaration.generator ? '*' : ''}`;
          const end = declaration.start + endOfKeywords(source.slice(declaration.start), declaration.generator);
          change(node.start, end, `;${words} ${DEFAULT}`);
        } else {
          module.exports.set('default', DEFAULT);
          change(node.start, node.start + source.slice(node.start).indexOf('default') + 'default'.length, `;const ${DEFAULT} =`);
        }
        break;
      }
    }
  }
  passOn(module);
  module.edits = edits.sort((a, b) => a.start - b.start);
  module.code = applyEdits(source, module.edits);
  if (inserted) module.shifts = shiftsOf(source, module.edits);
  return module;
}

const rangeOf = ({ start, end }: Node): Range => ({ start, end });

/** Where `async function *` or `class` ends. There may be comments between the words. */
const endOfKeywords = (text: string, isGenerator: boolean): number => {
  const words = /^(?:async(?:\s|\/\*[^]*?\*\/|\/\/.*\n)+)?(?:function|class)/.exec(text)![0].length;
  return isGenerator ? text.indexOf('*', words) + 1 : words;
};

/** What a module imports only to export it again has nothing to do with its own variables. */
function passOn(module: ModuleCode): void {
  const imports = new Map(module.imports.map((entry) => [entry.local, entry]));
  for (const [name, local] of module.exports) {
    const entry = imports.get(local);
    if (!entry) continue;
    module.exports.delete(name);
    module.reexports.set(name, { request: entry.request, name: entry.name, start: entry.start, end: entry.end });
  }
}

/** How many columns to go back, for the places after changes that are longer or shorter than before. */
export type Shifts = Map<number, [column: number, by: number][]>;

const LINE = /\r\n|[\n\r\u2028\u2029]/g;

/** Finds out which columns have moved. */
export function shiftsOf(source: string, edits: Edit[]): Shifts {
  const shifts: Shifts = new Map();
  let line = 1;
  let lineStart = 0;
  let moved = 0;
  LINE.lastIndex = 0;
  let next = LINE.exec(source);
  for (const { start, end, text } of edits) {
    while (next && next.index < end) {
      line++;
      lineStart = next.index + next[0].length;
      moved = 0;
      next = LINE.exec(source);
    }
    const by = text.length - (end - start);
    if (!by) continue;
    moved += by;
    const list = shifts.get(line) ?? [];
    list.push([end - lineStart + moved, by]);
    shifts.set(line, list);
  }
  return shifts;
}

/**
 * Replaces references to these imports by other expressions, such as `í0.name`. This is for imports whose value is not
 * there yet when the module starts, because modules import each other, or whose value changes later.
 */
export function rewrite(source: string, module: ModuleCode, names: Map<string, string>): { code: string; shifts: Shifts } {
  const edits = [...module.edits];
  const edit = (start: number, end: number, text: string): void => void edits.push({ start, end, text });
  replaceNames(module.program, names, edit);
  edits.sort((a, b) => a.start - b.start);
  return { code: applyEdits(source, edits), shifts: shiftsOf(source, edits) };
}

const isNode = (value: any): value is Node => typeof value?.type === 'string';

/** Calls `visit` for everything directly below a node. */
function eachChild(node: Node, visit: (child: Node) => void): void {
  for (const name in node) {
    const value = node[name];
    if (Array.isArray(value)) {
      for (const item of value) if (isNode(item)) visit(item);
    } else if (isNode(value)) {
      visit(value);
    }
  }
}

const isFunction = ({ type }: Node): boolean =>
  type === 'FunctionDeclaration' || type === 'FunctionExpression' || type === 'ArrowFunctionExpression';

/** The names that `var` declares, however deep in the blocks of a function. */
function varsIn(node: Node, found: (name: string) => void): void {
  if (isFunction(node) || node.type === 'ClassDeclaration' || node.type === 'ClassExpression') return;
  if (node.type === 'VariableDeclaration' && node.kind === 'var') {
    for (const { id } of node.declarations) namesIn(id, found);
  }
  eachChild(node, (child) => varsIn(child, found));
}

/** The names that a list of statements declares for itself. */
function declaredIn(statements: Node[], found: (name: string) => void): void {
  for (const node of statements) {
    if (node.type === 'VariableDeclaration') for (const { id } of node.declarations) namesIn(id, found);
    else if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id) found(node.id.name);
  }
}

function replaceNames(program: Node, names: Map<string, string>, edit: (start: number, end: number, text: string) => void): void {
  /** Where statements begin that follow others. A parenthesis there could continue the one before. */
  const starts = new Set<number>();
  type Hidden = Set<string>;

  /** Adds the names that something declares, if they are among those that matter. */
  const hide = (hidden: Hidden, declare: (found: (name: string) => void) => void): Hidden => {
    let more = hidden;
    declare((name) => {
      if (!names.has(name) || more.has(name)) return;
      if (more === hidden) more = new Set(hidden);
      more.add(name);
    });
    return more;
  };
  const replacement = (node: Node | null, hidden: Hidden): string | undefined =>
    (node?.type === 'Identifier' && !hidden.has(node.name) ? names.get(node.name) : undefined);

  const statements = (list: Node[], hidden: Hidden): void => {
    for (const node of list) {
      if (node.type === 'ExpressionStatement') starts.add(node.start);
      visit(node, hidden);
    }
  };

  /** What is called must not become a method of the object. */
  const callee = (node: Node, hidden: Hidden): void => {
    const text = replacement(node, hidden);
    if (text) edit(node.start, node.end, `${starts.has(node.start) ? ';' : ''}(0,${text})`);
    else visit(node, hidden);
  };

  const visit = (node: Node | null, hidden: Hidden): void => {
    if (!node) return;
    const below = (inner: Hidden) => eachChild(node, (child) => visit(child, inner));
    switch (node.type) {
      case 'Identifier': {
        const text = replacement(node, hidden);
        if (text) edit(node.start, node.end, text);
        return;
      }
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
      case 'MetaProperty':
      case 'BreakStatement':
      case 'ContinueStatement':
        return;
      case 'ExportNamedDeclaration':
        return visit(node.declaration, hidden);
      case 'MemberExpression':
        visit(node.object, hidden);
        if (node.computed) visit(node.property, hidden);
        return;
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (node.computed) visit(node.key, hidden);
        return visit(node.value, hidden);
      case 'Property': {
        if (node.computed) visit(node.key, hidden);
        if (!node.shorthand) return visit(node.value, hidden);
        // `{ name }` becomes `{ name: í0.name }`.
        const value = node.value.type === 'AssignmentPattern' ? node.value.left : node.value;
        const text = replacement(value, hidden);
        if (text) edit(value.start, value.end, `${value.name}: ${text}`);
        if (value !== node.value) visit(node.value.right, hidden);
        return;
      }
      case 'LabeledStatement':
        return visit(node.body, hidden);
      case 'CallExpression':
        callee(node.callee, hidden);
        for (const argument of node.arguments) visit(argument, hidden);
        return;
      case 'TaggedTemplateExpression':
        callee(node.tag, hidden);
        return visit(node.quasi, hidden);
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const own = hide(hidden, (found) => {
          if (node.type === 'FunctionExpression' && node.id) found(node.id.name);
          for (const parameter of node.params) namesIn(parameter, found);
          if (node.body.type !== 'BlockStatement') return;
          varsIn(node.body, found);
          declaredIn(node.body.body, found);
        });
        for (const parameter of node.params) visit(parameter, own);
        return visit(node.body, own);
      }
      case 'Program':
        return statements(node.body, hidden);
      case 'BlockStatement':
      case 'StaticBlock':
        return statements(node.body, hide(hidden, (found) => {
          if (node.type === 'StaticBlock') varsIn(node, found);
          declaredIn(node.body, found);
        }));
      case 'SwitchStatement': {
        visit(node.discriminant, hidden);
        const cases = node.cases as Node[];
        const own = hide(hidden, (found) => declaredIn(cases.flatMap(({ consequent }) => consequent), found));
        for (const { test, consequent } of cases) {
          visit(test, own);
          statements(consequent, own);
        }
        return;
      }
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const first = node.init ?? node.left;
        return below(hide(hidden, (found) => first && declaredIn([first], found)));
      }
      case 'CatchClause':
        return below(hide(hidden, (found) => namesIn(node.param, found)));
      case 'ClassDeclaration':
      case 'ClassExpression': {
        const own = hide(hidden, (found) => node.id && found(node.id.name));
        visit(node.superClass, own);
        return visit(node.body, own);
      }
      default:
        return below(hidden);
    }
  };
  visit(program, new Set());
}
