// SQL for one table at a time, without joins, indexes or transactions.

export type Value = string | number | boolean | null;

interface Column {
  name: string;
  type: string;
  /** SQL text. */
  default: string | null;
  notNull: boolean;
}

export interface Table {
  name: string;
  columns: Column[];
  rows: Value[][];
  /** For `serial`. */
  next: number;
}

export interface Result {
  columns: { name: string; type: string }[];
  rows: Value[][];
  /** What the server says at the end: `INSERT 0 1`. */
  tag: string;
}

/** Where the tables are kept. */
export interface TableStore {
  names(): string[];
  read(name: string): Table | null;
  write(table: Table): void;
  remove(name: string): void;
  now(): number;
  version: string;
}

export class SqlError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

type Token = { kind: 'word' | 'name' | 'text' | 'number' | 'symbol'; text: string };
type Row = Map<string, Value>;
type Expression = (row: Row) => Value;

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  const pattern = /--[^\n]*|\/\*[\s\S]*?\*\/|\s+|([a-z_][\w$]*)|"((?:[^"]|"")*)"|'((?:[^']|'')*)'|(\d+(?:\.\d+)?)|(::|<>|!=|<=|>=|\|\||[-+*\/%(),;=<>.[\]])|(.)/gis;
  for (const [, word, name, text, number, symbol, other] of sql.matchAll(pattern)) {
    if (word !== undefined) tokens.push({ kind: 'word', text: word.toLowerCase() });
    else if (name !== undefined) tokens.push({ kind: 'name', text: name.replaceAll('""', '"') });
    else if (text !== undefined) tokens.push({ kind: 'text', text: text.replaceAll("''", "'") });
    else if (number !== undefined) tokens.push({ kind: 'number', text: number });
    else if (symbol !== undefined) tokens.push({ kind: 'symbol', text: symbol });
    else if (other !== undefined) throw new SqlError('42601', other === "'" ? 'unterminated quoted string' : `syntax error at or near "${other}"`);
  }
  return tokens;
}

/** Runs everything in a text, which can have several statements. */
export function runSql(sql: string, store: TableStore): Result[] {
  const parser = new Parser(tokenize(sql), store);
  const results: Result[] = [];
  while (!parser.isAtEnd) {
    if (parser.accept(';')) continue;
    results.push(parser.statement());
    if (!parser.isAtEnd) parser.expect(';');
  }
  return results;
}

/** `serial` is only another way to write a number that counts up. */
const TYPES: Record<string, string> = { serial: 'integer', bigserial: 'bigint', int: 'integer', int4: 'integer', int8: 'bigint', bool: 'boolean', timestamptz: 'timestamp with time zone', varchar: 'character varying', float8: 'double precision' };
const TYPE_WORDS = ['with', 'without', 'time', 'zone', 'varying', 'precision'];
const COLUMN_WORDS = ['primary', 'not', 'null', 'default', 'unique', 'references', 'check', 'generated'];

const typeOfValue = (value: Value) => (typeof value === 'number' ? 'integer' : typeof value === 'boolean' ? 'boolean' : 'text');

/** `2026-12-23 21:29:27.169+00`, as Postgres writes it. */
const timestamp = (time: number) => new Date(time).toISOString().replace('T', ' ').replace(/\.?0*Z$/, '+00');

class Parser {
  readonly #tokens: Token[];
  readonly #store: TableStore;
  #at = 0;

  constructor(tokens: Token[], store: TableStore) {
    this.#tokens = tokens;
    this.#store = store;
  }

  get isAtEnd(): boolean {
    return this.#at >= this.#tokens.length;
  }

  accept(...words: string[]): boolean {
    const isThere = words.every((word, i) => {
      const token = this.#tokens[this.#at + i];
      return token && (token.kind === 'word' || token.kind === 'symbol') && token.text === word;
    });
    if (isThere) this.#at += words.length;
    return isThere;
  }

  expect(...words: string[]): void {
    if (!this.accept(...words)) this.#fail();
  }

  #fail(): never {
    const token = this.#tokens[this.#at];
    throw new SqlError('42601', token ? `syntax error at or near "${token.text}"` : 'syntax error at end of input');
  }

  #name(): string {
    const token = this.#tokens[this.#at++];
    if (token?.kind !== 'word' && token?.kind !== 'name') {
      this.#at--;
      this.#fail();
    }
    // The schema does not matter here.
    return this.accept('.') ? this.#name() : token.text;
  }

  #table(name = this.#name()): Table {
    const table = this.#store.read(name);
    if (!table) throw new SqlError('42P01', `relation "${name}" does not exist`);
    return table;
  }

  statement(): Result {
    if (this.accept('select')) return this.#select();
    if (this.accept('insert', 'into')) return this.#insert();
    if (this.accept('update')) return this.#update();
    if (this.accept('delete', 'from')) return this.#delete();
    if (this.accept('create', 'table')) return this.#create();
    if (this.accept('drop', 'table')) {
      const isOptional = this.accept('if', 'exists');
      const name = this.#name();
      if (!this.#store.read(name) && !isOptional) throw new SqlError('42P01', `table "${name}" does not exist`);
      this.#store.remove(name);
      return done('DROP TABLE');
    }
    if (this.accept('truncate')) {
      this.accept('table');
      this.#store.write({ ...this.#table(), rows: [] });
      return done('TRUNCATE TABLE');
    }
    for (const word of ['begin', 'commit', 'rollback', 'set', 'show']) {
      if (!this.accept(word)) continue;
      while (!this.isAtEnd && this.#tokens[this.#at]!.text !== ';') this.#at++;
      return done(word.toUpperCase());
    }
    return this.#fail();
  }

  #create(): Result {
    const isOptional = this.accept('if', 'not', 'exists');
    const name = this.#name();
    const columns: Column[] = [];
    this.expect('(');
    do {
      const column = this.#name();
      if (['primary', 'unique', 'constraint', 'foreign'].includes(column)) {
        this.#skipTo(',', ')');
        continue;
      }
      let type = this.#name();
      const isSerial = type.endsWith('serial');
      while (TYPE_WORDS.some((word) => this.#tokens[this.#at]?.text === word)) type += ` ${this.#name()}`;
      if (this.accept('(')) {
        this.#skipTo(')');
        this.expect(')');
      }
      if (this.accept('[', ']')) type += '[]';
      const counts = () => ({ default: `nextval('${name}_${column}_seq')`, notNull: true });
      const entry: Column = { name: column, type: TYPES[type] ?? type, default: null, notNull: false, ...(isSerial && counts()) };
      while (COLUMN_WORDS.some((word) => this.#tokens[this.#at]?.text === word)) {
        if (this.accept('not', 'null') || this.accept('primary', 'key')) {
          entry.notNull = true;
        } else if (this.accept('default')) {
          const from = this.#at;
          this.#primary();
          entry.default = this.#tokens.slice(from, this.#at).map(({ kind, text }) => (kind === 'text' ? `'${text.replaceAll("'", "''")}'` : text)).join('');
        } else if (this.accept('generated', 'always', 'as', 'identity') || this.accept('generated', 'by', 'default', 'as', 'identity')) {
          Object.assign(entry, counts());
        } else if (this.accept('references') || this.accept('check') || this.accept('generated')) {
          this.#skipTo(',', ')');
        } else {
          this.#at++;
        }
      }
      columns.push(entry);
    } while (this.accept(','));
    this.expect(')');
    if (this.#store.read(name)) {
      if (!isOptional) throw new SqlError('42P07', `relation "${name}" already exists`);
    } else {
      this.#store.write({ name, columns, rows: [], next: 1 });
    }
    return done('CREATE TABLE');
  }

  /** Stops in front of one of these, outside of brackets. */
  #skipTo(...symbols: string[]): void {
    for (let depth = 0; !this.isAtEnd; this.#at++) {
      const { text } = this.#tokens[this.#at]!;
      if (depth === 0 && symbols.includes(text)) return;
      if (text === '(') depth++;
      if (text === ')') depth--;
    }
  }

  #insert(): Result {
    const table = this.#table();
    const names = this.accept('(') ? this.#names() : table.columns.map(({ name }) => name);
    for (const name of names) this.#column(table, name);
    const added: Value[][] = [];
    let { next } = table;
    this.expect('values');
    do {
      this.expect('(');
      const values: (Value | undefined)[] = [];
      do values.push(this.accept('default') ? undefined : this.#expression()(new Map()));
      while (this.accept(','));
      this.expect(')');
      if (values.length > names.length) throw new SqlError('42601', 'INSERT has more expressions than target columns');
      added.push(
        table.columns.map((column) => {
          let value = values[names.indexOf(column.name)];
          if (value === undefined && column.default?.startsWith('nextval')) value = next++;
          else if (value === undefined && column.default) value = new Parser(tokenize(column.default), this.#store).#expression()(new Map());
          value ??= null;
          if (value === null && column.notNull) throw new SqlError('23502', `null value in column "${column.name}" of relation "${table.name}" violates not-null constraint`);
          return convert(value, column.type);
        }),
      );
    } while (this.accept(','));
    const returned = this.#returning(table, added);
    this.#store.write({ ...table, rows: [...table.rows, ...added], next });
    return { ...returned, tag: `INSERT 0 ${added.length}` };
  }

  #update(): Result {
    const table = this.#table();
    this.expect('set');
    const changes: [number, Expression][] = [];
    do {
      const index = this.#column(table, this.#name());
      this.expect('=');
      changes.push([index, this.#expression()]);
    } while (this.accept(','));
    const isWanted = this.#where();
    const changed: Value[][] = [];
    const rows = table.rows.map((row) => {
      const values = named(table, row);
      if (!isWanted(values)) return row;
      const copy = [...row];
      for (const [index, expression] of changes) copy[index] = convert(expression(values), table.columns[index]!.type);
      changed.push(copy);
      return copy;
    });
    const returned = this.#returning(table, changed);
    this.#store.write({ ...table, rows });
    return { ...returned, tag: `UPDATE ${changed.length}` };
  }

  #delete(): Result {
    const table = this.#table();
    const isWanted = this.#where();
    const gone = table.rows.filter((row) => isWanted(named(table, row)));
    const returned = this.#returning(table, gone);
    if (gone.length > 0) this.#store.write({ ...table, rows: table.rows.filter((row) => !gone.includes(row)) });
    return { ...returned, tag: `DELETE ${gone.length}` };
  }

  #select(): Result {
    const from = this.#at;
    this.#skipTo('from', ';');
    const stop = this.#at;
    const table: Table = this.accept('from') ? this.#source() : { name: '', columns: [], rows: [[]], next: 0 };
    const after = this.#at;
    this.#at = from;
    const outputs = this.#outputs(table);
    if (this.#at !== stop) this.#fail();
    this.#at = after;
    const isWanted = this.#where();
    let rows = table.rows.filter((row) => isWanted(named(table, row)));
    if (this.accept('order', 'by')) {
      const keys: [Expression, number][] = [];
      do keys.push([this.#expression(), this.accept('desc') ? -1 : (this.accept('asc'), 1)]);
      while (this.accept(','));
      rows = [...rows].sort((a, b) => {
        for (const [key, direction] of keys) {
          const [first, second] = [key(named(table, a)), key(named(table, b))];
          if (first !== second) return first === null ? 1 : second === null ? -1 : first < second ? -direction : direction;
        }
        return 0;
      });
    }
    if (this.accept('limit')) rows = rows.slice(0, Number(this.#expression()(new Map())));
    if (outputs.some(({ total }) => total)) {
      const counted = outputs.map(({ total, value }) => (total ? total(rows.map((row) => named(table, row))) : value(new Map())));
      return { columns: outputs.map(({ name }) => ({ name, type: 'bigint' })), rows: [counted], tag: 'SELECT 1' };
    }
    const values = rows.map((row) => outputs.map(({ value }) => value(named(table, row))));
    return { columns: outputs.map(({ name, type }, i) => ({ name, type: type ?? typeOfValue(values[0]?.[i] ?? null) })), rows: values, tag: `SELECT ${rows.length}` };
  }

  /** A table, or one of the two lists of tables that people ask for. */
  #source(): Table {
    const name = this.#name();
    const text = (name: string): Column => ({ name, type: 'text', default: null, notNull: false });
    if (name === 'pg_tables' || name === 'tables') {
      return { name, columns: ['schemaname', 'tablename', 'tableowner'].map(text), rows: this.#store.names().map((table) => ['public', table, 'postgres']), next: 0 };
    }
    return this.#table(name);
  }

  #outputs(table: Table): { name: string; type?: string; value: Expression; total?: (rows: Row[]) => Value }[] {
    const outputs: { name: string; type?: string; value: Expression; total?: (rows: Row[]) => Value }[] = [];
    do {
      if (this.accept('*')) {
        for (const { name, type } of table.columns) outputs.push({ name, type, value: (row) => row.get(name) ?? null });
        continue;
      }
      const { text, kind } = this.#tokens[this.#at] ?? { text: '', kind: 'symbol' };
      const isCall = kind === 'word' && this.#tokens[this.#at + 1]?.text === '(';
      let total: ((rows: Row[]) => Value) | undefined;
      let value: Expression = () => null;
      if (isCall && ['count', 'max', 'min', 'sum'].includes(text)) {
        this.#at += 2;
        const of: Expression = this.accept('*') ? () => 1 : this.#expression();
        this.expect(')');
        total = (rows) => {
          const values = rows.map(of).filter((value) => value !== null);
          if (text === 'count') return values.length;
          if (values.length === 0) return null;
          if (text === 'sum') return values.reduce<number>((sum, value) => sum + Number(value), 0);
          return values.reduce((best, value) => ((text === 'max') === (value > best) ? value : best));
        };
      } else {
        value = this.#expression();
      }
      const column = table.columns.find(({ name }) => name === text);
      const next = this.#tokens[this.#at];
      const isNamed = this.accept('as') || (next?.kind === 'word' && !['from', 'where', 'order', 'limit'].includes(next.text)) || next?.kind === 'name';
      outputs.push({ name: isNamed ? this.#name() : column || isCall ? text : '?column?', type: column?.type, value, total });
    } while (this.accept(','));
    return outputs;
  }

  #returning(table: Table, rows: Value[][]): Omit<Result, 'tag'> {
    if (!this.accept('returning')) return { columns: [], rows: [] };
    const outputs = this.#outputs(table);
    return { columns: outputs.map(({ name, type = 'text' }) => ({ name, type })), rows: rows.map((row) => outputs.map(({ value }) => value(named(table, row)))) };
  }

  #where(): (row: Row) => boolean {
    if (!this.accept('where')) return () => true;
    const condition = this.#expression();
    return (row) => condition(row) === true;
  }

  #names(): string[] {
    const names = [];
    do names.push(this.#name());
    while (this.accept(','));
    this.expect(')');
    return names;
  }

  #column(table: Table, name: string): number {
    const index = table.columns.findIndex((column) => column.name === name);
    if (index < 0) throw new SqlError('42703', `column "${name}" of relation "${table.name}" does not exist`);
    return index;
  }

  // --- Expressions, from the loosest to the tightest ---------------------------------

  #expression(): Expression {
    let left = this.#and();
    while (this.accept('or')) {
      const [a, b] = [left, this.#and()];
      left = (row) => a(row) === true || b(row) === true;
    }
    return left;
  }

  #and(): Expression {
    let left = this.#comparison();
    while (this.accept('and')) {
      const [a, b] = [left, this.#comparison()];
      left = (row) => a(row) === true && b(row) === true;
    }
    return left;
  }

  #comparison(): Expression {
    if (this.accept('not')) {
      const value = this.#comparison();
      return (row) => value(row) !== true;
    }
    const left = this.#sum();
    if (this.accept('is')) {
      const isNot = this.accept('not');
      this.expect('null');
      return (row) => (left(row) === null) !== isNot;
    }
    const isNot = this.accept('not');
    for (const word of ['like', 'ilike']) {
      if (!this.accept(word)) continue;
      const pattern = this.#sum();
      return (row) => {
        const text = String(pattern(row)).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('%', '.*').replaceAll('_', '.');
        return new RegExp(`^${text}$`, word === 'ilike' ? 'is' : 's').test(String(left(row))) !== isNot;
      };
    }
    if (this.accept('in')) {
      this.expect('(');
      const items: Expression[] = [];
      do items.push(this.#expression());
      while (this.accept(','));
      this.expect(')');
      return (row) => items.some((item) => compare(left(row), item(row)) === 0) !== isNot;
    }
    for (const [symbol, test] of Object.entries(COMPARISONS)) {
      if (!this.accept(symbol)) continue;
      const right = this.#sum();
      return (row) => {
        const [a, b] = [left(row), right(row)];
        return a === null || b === null ? null : test(compare(a, b));
      };
    }
    return left;
  }

  #sum(): Expression {
    let left = this.#product();
    for (;;) {
      const symbol = ['+', '-', '||'].find((symbol) => this.accept(symbol));
      if (!symbol) return left;
      const [a, b] = [left, this.#product()];
      left = symbol === '||' ? (row) => `${a(row)}${b(row)}` : (row) => Number(a(row)) + (symbol === '+' ? 1 : -1) * Number(b(row));
    }
  }

  #product(): Expression {
    let left = this.#primary();
    for (;;) {
      const symbol = ['*', '/', '%'].find((symbol) => this.accept(symbol));
      if (!symbol) return left;
      const [a, b] = [left, this.#primary()];
      left = (row) => {
        const [first, second] = [Number(a(row)), Number(b(row))];
        if (symbol !== '*' && second === 0) throw new SqlError('22012', 'division by zero');
        return symbol === '*' ? first * second : symbol === '/' ? Math.trunc(first / second) : first % second;
      };
    }
  }

  #primary(): Expression {
    let value: Expression;
    const token = this.#tokens[this.#at++];
    if (!token) {
      this.#fail();
    } else if (token.kind === 'text') {
      value = () => token.text;
    } else if (token.kind === 'number') {
      value = () => Number(token.text);
    } else if (token.text === '(' && token.kind === 'symbol') {
      value = this.#expression();
      this.expect(')');
    } else if (token.text === '-' && token.kind === 'symbol') {
      const inner = this.#primary();
      value = (row) => -Number(inner(row));
    } else if (token.kind === 'word' && ['true', 'false', 'null'].includes(token.text)) {
      const constant = token.text === 'null' ? null : token.text === 'true';
      value = () => constant;
    } else if (token.kind === 'word' && this.accept('(')) {
      const args: Expression[] = [];
      while (!this.accept(')')) {
        args.push(this.#expression());
        this.accept(',');
      }
      value = this.#call(token.text, args);
    } else if (token.kind === 'word' || token.kind === 'name') {
      const constant = { current_user: 'postgres', current_timestamp: timestamp(this.#store.now()) }[token.text];
      value = (row) => {
        if (constant !== undefined && !row.has(token.text)) return constant;
        if (!row.has(token.text)) throw new SqlError('42703', `column "${token.text}" does not exist`);
        return row.get(token.text)!;
      };
    } else {
      this.#at--;
      this.#fail();
    }
    while (this.accept('::')) this.#name();
    return value;
  }

  #call(name: string, args: Expression[]): Expression {
    const [first = () => null] = args;
    switch (name) {
      case 'now': return () => timestamp(this.#store.now());
      case 'version': return () => this.#store.version;
      case 'current_database': return () => 'postgres';
      case 'lower': return (row) => String(first(row)).toLowerCase();
      case 'upper': return (row) => String(first(row)).toUpperCase();
      case 'length': return (row) => [...String(first(row))].length;
      case 'coalesce': return (row) => args.map((arg) => arg(row)).find((value) => value !== null) ?? null;
      default: throw new SqlError('42883', `function ${name}() does not exist`);
    }
  }
}

const COMPARISONS: Record<string, (order: number) => boolean> = {
  '=': (order) => order === 0,
  '<>': (order) => order !== 0,
  '!=': (order) => order !== 0,
  '<=': (order) => order <= 0,
  '>=': (order) => order >= 0,
  '<': (order) => order < 0,
  '>': (order) => order > 0,
};

/** Clients send most values as text, so `id = '3'` has to work. */
function compare(a: Value, b: Value): number {
  if (a === null || b === null) return a === b ? 0 : 1;
  if (typeof a === 'number' || typeof b === 'number') return Number(a) - Number(b);
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function convert(value: Value, type: string): Value {
  if (value === null) return null;
  if (/int|double|numeric|real/.test(type)) {
    if (Number.isNaN(Number(value))) throw new SqlError('22P02', `invalid input syntax for type ${type}: "${value}"`);
    return Number(value);
  }
  if (type === 'boolean') return value === true || /^(t|true|yes|on|1)$/i.test(String(value));
  return String(value);
}

const named = (table: Table, row: Value[]): Row => new Map(table.columns.map(({ name }, i) => [name, row[i] ?? null]));

const done = (tag: string): Result => ({ columns: [], rows: [], tag });
