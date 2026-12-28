// `AsyncLocalStorage` across `await`.
//
// V8 can remember a value of the program at each `await`, and set it again when the function goes on. Node keeps its
// contexts there, and browsers do not give that away. So the code of programs changes: it does the same by itself.
//
//     await work()   becomes   (ç2=await (ç2=work(),ç1=ç.now,ç2),ç.now=ç1,ç1=ç,ç2)
//
// `ç.now` is the context, `ç1` the one to go back to, or `ç` if the function does not wait, and `ç2` holds values on
// their way. If the promise fails, the next `catch` or `finally` takes the context back. Lines stay where they are,
// and transform.ts puts the columns right.

import type { Edit, Node } from './transform.ts';

/** The global object with the context. In code that people write, this name does not occur. */
export const CONTEXT = 'ç';
const BEFORE = `${CONTEXT}1`;
const VALUE = `${CONTEXT}2`;

/** One function while it is read. */
interface Scope {
  waits: boolean;
  /** What `ç1` is outside of an `await`: `ç`, or the variable of the loop with `for await` around. */
  resting: string;
  loops: number;
  /** Edits that are only necessary if the function waits. */
  handlers: Edit[];
}

const isNode = (value: any): value is Node => typeof value?.type === 'string';
const isFunction = ({ type }: Node): boolean =>
  type === 'FunctionDeclaration' || type === 'FunctionExpression' || type === 'ArrowFunctionExpression';

/** Acorn with `bodyStart` at each function: the tree does not say where the parentheses around a body begin. */
export function withBodyStarts<Base extends new (...args: any[]) => any>(Parser: Base): Base {
  return class extends Parser {
    parseFunctionBody(node: Node, ...rest: unknown[]): unknown {
      node.bodyStart = this.start;
      return super.parseFunctionBody(node, ...rest);
    }
  };
}

/** What to insert, in the order of the places. The tree comes from a parser `withBodyStarts`. */
export function contextEdits(program: Node): Edit[] {
  const edits: Edit[] = [];
  /** Statements that follow others. A parenthesis there could continue the one before. */
  const starts = new Set<number>();
  const insert = (at: number, text = ''): Edit => {
    const edit = { start: at, end: at, text };
    edits.push(edit);
    return edit;
  };
  const begin = (): Scope => ({ waits: false, resting: CONTEXT, loops: 0, handlers: [] });
  const declare = ({ loops }: Scope): string =>
    `;let ${BEFORE}=${CONTEXT},${VALUE}${Array.from({ length: loops }, (_, index) => `,${CONTEXT}${index + 3}`).join('')};`;
  const finish = (scope: Scope): void => {
    if (!scope.waits) for (const edit of scope.handlers) edit.text = '';
  };

  const below = (node: Node, scope: Scope): void => {
    for (const name in node) {
      const value = node[name];
      if (Array.isArray(value)) {
        for (const item of value) if (isNode(item)) visit(item, scope);
      } else if (isNode(value)) {
        visit(value, scope);
      }
    }
  };
  const list = (statements: Node[]): void => {
    for (const { type, start } of statements) if (type === 'ExpressionStatement') starts.add(start);
  };

  const visitFunction = (node: Node): void => {
    const scope = begin();
    for (const parameter of node.params) visit(parameter, begin());
    if (node.body.type !== 'BlockStatement') {
      const head = insert(node.bodyStart);
      visit(node.body, scope);
      const tail = insert(node.end);
      if (scope.waits) [head.text, tail.text] = [`{${declare(scope).slice(1)}return `, '}'];
      return;
    }
    const directive = (node.body.body as Node[]).findLast((statement) => statement.directive !== undefined);
    const head = insert(directive ? directive.end : node.body.start + 1);
    visit(node.body, scope);
    if (scope.waits) head.text = declare(scope);
    finish(scope);
  };

  /** At the start of a block where the function may go on after a promise that has failed. */
  const visitHandler = (block: Node, scope: Scope): void => {
    scope.handlers.push(insert(block.start + 1, `if(${BEFORE}!==${CONTEXT})${CONTEXT}.now=${BEFORE},${BEFORE}=${scope.resting};`));
    visit(block, scope);
  };

  /** `for await`, with `outer` as what is replaced: the labels in front belong to it. */
  const visitLoop = (node: Node, scope: Scope, outer: Node): void => {
    scope.waits = true;
    const { resting } = scope;
    const own = `${CONTEXT}${3 + scope.loops++}`;
    insert(outer.start, '{');
    visit(node.left, scope);
    insert(node.right.start, `(${VALUE}=(`);
    visit(node.right, scope);
    insert(node.right.end, `),${own}=${BEFORE}=${CONTEXT}.now,${VALUE})`);
    scope.resting = own;
    insert(node.body.start, `{${CONTEXT}.now=${BEFORE}=${own};`);
    visit(node.body, scope);
    insert(node.body.end, '}');
    scope.resting = resting;
    insert(outer.end, `${CONTEXT}.now=${own};${BEFORE}=${resting}}`);
  };

  const visit = (node: Node, scope: Scope): void => {
    if (isFunction(node)) return visitFunction(node);
    switch (node.type) {
      case 'AwaitExpression':
        scope.waits = true;
        insert(node.start, `${starts.has(node.start) ? ';' : ''}(${VALUE}=`);
        insert(node.start + 'await'.length, `(${VALUE}=`);
        visit(node.argument, scope);
        insert(node.end, `,${BEFORE}=${CONTEXT}.now,${VALUE}),${CONTEXT}.now=${BEFORE},${BEFORE}=${scope.resting},${VALUE})`);
        return;
      case 'LabeledStatement': {
        let inner = node;
        while (inner.type === 'LabeledStatement') inner = inner.body;
        if (inner.type === 'ForOfStatement' && inner.await) return visitLoop(inner, scope, node);
        return visit(node.body, scope);
      }
      case 'ForOfStatement':
        if (node.await) return visitLoop(node, scope, node);
        break;
      case 'TryStatement':
        visit(node.block, scope);
        if (node.handler) {
          if (node.handler.param) visit(node.handler.param, scope);
          visitHandler(node.handler.body, scope);
        }
        if (node.finalizer) visitHandler(node.finalizer, scope);
        return;
      case 'Program':
      case 'BlockStatement':
        list(node.body);
        break;
      case 'StaticBlock':
        list(node.body);
        return below(node, begin());
      case 'SwitchCase':
        list(node.consequent);
        break;
    }
    below(node, scope);
  };

  const outside = begin();
  const directive = (program.body as Node[]).findLast((statement) => statement.directive !== undefined);
  const head = insert(directive?.end ?? program.body[0]?.start ?? 0);
  visit(program, outside);
  if (outside.waits) head.text = declare(outside);
  finish(outside);
  return edits.filter(({ text }) => text).sort((a, b) => a.start - b.start);
}

export function applyEdits(code: string, edits: Edit[]): string {
  let changed = '';
  let done = 0;
  for (const { start, end, text } of edits) {
    changed += code.slice(done, start) + text;
    done = end;
  }
  return changed + code.slice(done);
}
