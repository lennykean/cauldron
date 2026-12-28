// The options of the command line: `OptionsParser` in node_options-inl.h.

import { description } from './environment.ts';

/** `OptionType`. */
const Type = { NoOp: 0, V8: 1, Boolean: 2, Integer: 3, UInteger: 4, String: 5, HostPort: 6, StringList: 7 } as const;

interface OptionInfo {
  helpText: string;
  /** 0: also allowed in NODE_OPTIONS. */
  envVarSettings: number;
  type: number;
  defaultIsTrue: boolean;
}

export type Values = Record<string, any>;

const infos = new Map(description.options.options.map as unknown as [string, OptionInfo][]);
const aliases = new Map(description.options.aliases.map as unknown as [string, string[]][]);

/** What an option sets besides itself, from the calls of `Implies` in node_options.cc. */
const IMPLIED: Record<string, string[]> = {
  '--inspect-brk': ['--inspect'],
  '--inspect-brk-node': ['--inspect'],
  '--inspect-wait': ['--inspect'],
  '--experimental-require-module': ['--require-module'],
  '--env-file': ['[has_env_file_string]'],
  '--env-file-if-exists': ['[has_env_file_string]'],
  '--test-random-seed': ['[has_test_random_seed]'],
  '--trace-env-js-stack': ['--trace-env'],
  '--trace-env-native-stack': ['--trace-env'],
  '--watch-path': ['--watch'],
  '--eval': ['[has_eval_string]'],
  '--experimental-transform-types': ['--strip-types', '--enable-source-maps'],
  '--report-signal': ['--report-on-signal'],
  '--build-snapshot-config': ['--build-snapshot'],
  '--use-openssl-ca': ['[ssl_openssl_cert_store]'],
};

/** V8 has hundreds of them. These parts are in the names of those that people use. */
const V8_OPTION = new RegExp(`^--(?:no-)?(?:${[
  'max-|min-|stack-|expose-gc|harmony|js-|trace|allow-natives|jitless|opt|turbo|maglev|sparkplug|lite-mode|gc-|heap-|perf|prof',
  'optimize-|always-|single-threaded|predictable|semi-space|initial-|abort-on-|disallow-|interpreted-|random-|hash-seed|wasm|experimental-wasm',
  'log|logfile|print-|stress|use-|enable-|rehash|es-staging|concurrent|parallel|scavenger|verify|v8-options|huge-max|regexp|lazy|flush',
].join('|')})`);

export const defaults = (): Values => {
  const values = structuredCloneOf(description.optionValues);
  // A debugger would need a V8 that belongs to the program. People debug with the Node of their image.
  return Object.assign(Object.create(null), values);
};

const structuredCloneOf = (values: object): Values => JSON.parse(JSON.stringify(values));

function set(values: Values, name: string, value: unknown): void {
  values[name] = value;
  if (typeof value === 'boolean' && name.startsWith('--')) values[`--no-${name.slice(2)}`] = !value;
}

function readHostPort(text: string, before: { host: string; port: number }): { host: string; port: number } {
  const [, host, port] = /^(?:(.*):)?(\d+)$/.exec(text) ?? [undefined, text, undefined];
  return { host: host ?? before.host, port: port === undefined ? before.port : Number(port) };
}

/**
 * Reads options until something else comes, and returns the rest. The first one is the program itself, and stays.
 * Throws a text that says what is wrong.
 */
export function parse(args: string[], values: Values, isFromEnvironment = false): { rest: string[]; options: string[] } {
  const [program, ...left] = args;
  const total = left.length;
  /** What aliases have added. These are not in `process.execArgv`. */
  let synthetic: string[] = [];
  const isEmpty = () => !synthetic.length && !left.length;
  const first = () => (synthetic.length ? synthetic[0]! : left[0]!);
  const take = () => (synthetic.length ? synthetic.shift()! : left.shift()!);
  while (!isEmpty()) {
    if (first().length <= 1 || !first().startsWith('-')) break;
    const arg = take();
    if (arg === '--') {
      if (isFromEnvironment) throw '-- is not allowed in NODE_OPTIONS';
      break;
    }
    const equals = arg.startsWith('--') ? arg.indexOf('=') : -1;
    let name = equals < 0 ? arg : arg.slice(0, equals);
    const original = equals < 0 ? name : `${name}=`;
    name = name.slice(0, 2) + name.slice(2).replaceAll('_', '-');
    const isNegated = name.startsWith('--no-');
    if (isNegated) name = `--${name.slice(5)}`;
    for (;;) {
      const expansion = aliases.get(name) ?? (equals >= 0 ? aliases.get(`${name}=`) : undefined)
        ?? (!isEmpty() && first() && !first().startsWith('-') ? aliases.get(`${name} <arg>`) : undefined);
      if (!expansion) break;
      const before = name;
      name = expansion[0]!;
      synthetic = [...expansion.slice(1), ...synthetic];
      if (name === before) break;
    }
    const info = infos.get(name);
    if (isFromEnvironment && (info ? info.envVarSettings !== 0 : !V8_OPTION.test(name))) {
      throw `${original} is not allowed in NODE_OPTIONS`;
    }
    if (!isNegated) for (const implied of IMPLIED[name] ?? []) set(values, implied, true);
    if (!info || info.type === Type.V8) {
      if (!V8_OPTION.test(name) && !info) throw `bad option: ${arg}`;
      values[`v8:${name}`] = isNegated ? 'false' : equals < 0 ? 'true' : arg.slice(equals + 1);
      continue;
    }
    const { type } = info;
    if (isNegated && type !== Type.Boolean) throw `${arg} is an invalid negation because it is not a boolean option`;
    if (type === Type.NoOp) continue;
    if (type === Type.Boolean) {
      set(values, name, !isNegated);
      continue;
    }
    const isOptional = name === '--run';
    let value = '';
    if (equals >= 0) {
      value = arg.slice(equals + 1);
      if (!value && !isOptional) throw `${original} requires an argument`;
    } else if (isEmpty() || (isOptional && first().startsWith('-'))) {
      if (!isOptional) throw `${original} requires an argument`;
    } else {
      value = take();
      if (value.startsWith('-')) throw `${original} requires an argument`;
      if (value.startsWith('\\-')) value = value.slice(1);
    }
    if (type === Type.String) values[name] = value;
    else if (type === Type.StringList) values[name] = [...(values[name] as string[]), value];
    else if (type === Type.HostPort) values[name] = readHostPort(value, values[name]);
    else values[name] = Math.trunc(Number.parseFloat(value)) || 0;
  }
  check(values);
  return { rest: [program!, ...left], options: args.slice(1, 1 + total - left.length) };
}

/** `CheckOptions`: what does not go together. */
function check(values: Values): void {
  const types = ['', 'commonjs', 'module', 'commonjs-typescript', 'module-typescript'];
  if (!types.includes(values['--input-type'])) {
    throw '--input-type must be "module","commonjs", "module-typescript" or "commonjs-typescript"';
  }
  if (values['--check'] && values['[has_eval_string]']) throw 'either --check or --eval can be used, not both';
  const modes = ['', 'warn-with-error-code', 'throw', 'strict', 'warn', 'none'];
  if (!modes.includes(values['--unhandled-rejections'])) throw 'invalid value for --unhandled-rejections';
  if (values['--tls-min-v1.3'] && values['--tls-max-v1.2']) {
    throw 'either --tls-min-v1.3 or --tls-max-v1.2 can be used, not both';
  }
  if (values['--test']) {
    if (values['--check']) throw 'either --test or --check can be used, not both';
    if (values['[has_eval_string]']) throw 'either --test or --eval can be used, not both';
    if (values['--interactive']) throw 'either --test or --interactive can be used, not both';
  }
  if (values['--watch']) {
    for (const other of ['--check', '--interactive']) {
      if (values[other]) throw `either --watch or ${other} can be used, not both`;
    }
    if (values['[has_eval_string]']) throw 'either --watch or --eval can be used, not both';
  }
}

/** `ParseNodeOptionsEnvVar`: like a shell, but only with double quotes. */
export function splitOptions(text: string): string[] {
  const parts: string[] = [];
  let isInText = false;
  let isNew = true;
  for (let index = 0; index < text.length; index++) {
    let char = text[index]!;
    if (char === '\\' && isInText) {
      if (index + 1 === text.length) throw 'invalid value for NODE_OPTIONS (invalid escape)\n';
      char = text[++index]!;
    } else if (char === ' ' && !isInText) {
      isNew = true;
      continue;
    } else if (char === '"') {
      isInText = !isInText;
      continue;
    }
    if (isNew) parts.push(char);
    else parts[parts.length - 1] += char;
    isNew = false;
  }
  if (isInText) throw 'invalid value for NODE_OPTIONS (unterminated string)\n';
  return parts;
}

export const makeOptions = (values: () => Values) => ({
  getCLIOptionsValues: values,
  getCLIOptionsInfo: () => ({ options: new Map(infos), aliases: new Map(aliases) }),
  getEmbedderOptions: () => ({ __proto__: null, ...description.embedder }),
  getOptionsAsFlags: () => [...infos].flatMap(([name, { type, defaultIsTrue }]) => {
    const value = values()[name];
    if (name.startsWith('[') || type === Type.NoOp || type === Type.V8) return [];
    if (type === Type.Boolean) return value === defaultIsTrue ? [] : [value ? name : `--no-${name.slice(2)}`];
    if (type === Type.StringList) return (value as string[]).map((item) => `${name}=${item}`);
    if (type === Type.HostPort) return [`${name}=${[value.host, value.port].filter(Boolean).join(':')}`];
    return value === '' ? [] : [`${name}=${value}`];
  }),
  getEnvOptionsInputType: () => ({}),
  getNamespaceOptionsInputType: () => new Map(),
  parseNodeOptionsEnvVar: (text: string) => splitOptions(text),
  types: description.optionTypes,
  envSettings: description.envSettings,
  noGlobalSearchPaths: false,
  shouldNotRegisterESMLoader: false,
});
