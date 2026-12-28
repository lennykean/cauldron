// Starts Node's JavaScript, as src/node_realm.cc and src/node.cc do.
//
// `prepare` does everything that is the same for all programs. It runs before the worker knows which one that will
// be. Node keeps the result of this in its snapshot. `start` does the rest.

import { enterScope } from './async.ts';
import { compileBuiltin } from './bindings/builtins.ts';
import { makeBinding } from './bindings/index.ts';
import { markLoopStart } from './bindings/performance.ts';
import { offerInspector } from './bindings/small.ts';
import { isTerminal } from './bindings/util.ts';
import { description, environment, hidePrivateSymbols, privateSymbols, symbols, type LoadedProgram } from './environment.ts';
import { run } from './loop.ts';
import { defaults, parse, splitOptions } from './options.ts';
import { compileFunction } from './stacks.ts';
import { exit, writeAll } from './system.ts';
import { rememberExtraCertificates } from './bindings/secure_context.ts';
import { ownStart } from './threads.ts';
import { makeEnv, setVariables, variable } from './variables.ts';
import { prepareContexts } from './waiting.ts';

/** Values that nobody can change, as in C++. */
const constant = (value: unknown): PropertyDescriptor => ({ value, enumerable: true, writable: false, configurable: false });

function makeProcess(): object {
  // The name of the class is visible: `process.constructor.name`, and in what `util.inspect` shows.
  const Process = compileFunction('return function process() {}', 'node:process', [])() as new () => object;
  const process = new Process() as any;
  process[privateSymbols.exit_info_private_symbol!] = environment.exit;
  Object.defineProperties(process, {
    version: constant(description.version),
    versions: { ...constant(Object.defineProperties({}, Object.fromEntries(
      Object.entries(description.versions).map(([name, version]) => [name, constant(version)]),
    ))), configurable: true },
    arch: constant('arm64'),
    platform: constant('linux'),
    release: constant(Object.defineProperties({}, Object.fromEntries(
      Object.entries(description.release).map(([name, value]) => [name, constant(value)]),
    ))),
  });
  process._rawDebug = (text: string) => writeAll(2, `${text}\n`);
  return process;
}

/** Runs a script of `lib/` that sets something up. */
const runBuiltin = (id: string): unknown =>
  compileBuiltin(id)(environment.process, environment.requireBuiltin, environment.internalBinding, environment.primordials);

/** Everything until Node would write its snapshot. */
export function prepare(): void {
  hidePrivateSymbols();
  const { perContext, primordials } = environment;
  perContext.primordials = primordials;
  const run = (name: string) => compileBuiltin(`internal/per_context/${name}`)(perContext, primordials, privateSymbols, symbols);
  prepareContexts(() => run('primordials'));
  run('domexception');
  run('messageport');
  environment.process = makeProcess();
  environment.options = defaults();
  const noLinked = (name: string) => {
    throw new Error(`No such binding: ${name}`);
  };
  compileBuiltin('internal/bootstrap/realm')(environment.process, noLinked, makeBinding, primordials);
  runBuiltin('internal/bootstrap/node');
  runBuiltin('internal/bootstrap/web/exposed-wildcard');
  runBuiltin('internal/bootstrap/web/exposed-window-or-worker');
  runBuiltin(`internal/bootstrap/switches/${ownStart() ? 'is_not_main_thread' : 'is_main_thread'}`);
  runBuiltin(`internal/bootstrap/switches/${ownStart() ? 'does_not_own_process_state' : 'does_own_process_state'}`);
  environment.process.env = makeEnv();
}

/** Says what is wrong with the options, and ends. */
function refuse(program: string, problem: unknown): never {
  if (typeof problem !== 'string') throw problem;
  writeAll(2, `${program}: ${problem}\n`);
  exit(description.exitCodes.kInvalidCommandLineArgument);
}

/**
 * A repository can set variables for its container, and with this one Node takes every certificate. The person would not
 * know that their extensions do so as well. An extension that sets it itself gets what Node does.
 */
function keepChecks(env: string[]): string[] {
  const isIt = (entry: string) => entry.startsWith('NODE_TLS_REJECT_UNAUTHORIZED=');
  if (env.some((entry) => isIt(entry) && entry.endsWith('=0'))) {
    writeAll(2, 'NODE_TLS_REJECT_UNAUTHORIZED of the container does not count for extensions: certificates are checked\n');
  }
  return env.filter((entry) => !isIt(entry));
}

function readOptions(): void {
  const { args, env, main } = environment.program;
  const thread = ownStart();
  if (thread) {
    setVariables(thread.env);
    rememberExtraCertificates();
    environment.options = thread.options;
    environment.argv = args;
    environment.execArgv = thread.execArgv;
    return;
  }
  setVariables(main ? keepChecks(env) : env);
  rememberExtraCertificates();
  const { options } = environment;
  const program = args[0] ?? 'node';
  try {
    const more = variable('NODE_OPTIONS');
    // Those are for the programs of the container, and not for one that the page brings.
    if (more && !environment.program.main) parse([program, ...splitOptions(more)], options, true);
    const { rest, options: own } = parse(args.length ? args : [program], options);
    environment.argv = rest;
    environment.execArgv = own;
  } catch (problem) {
    refuse(program, problem);
  }
  if (variable('NODE_NO_WARNINGS') === '1') options['--warnings'] = false;
  if (variable('NODE_PRESERVE_SYMLINKS') === '1') options['--preserve-symlinks'] = true;
  if (variable('NODE_PRESERVE_SYMLINKS_MAIN') === '1') options['--preserve-symlinks-main'] = true;
  if (variable('NODE_PENDING_DEPRECATION') === '1') options['--pending-deprecation'] = true;
  if (variable('NODE_USE_SYSTEM_CA') === '1') options['--use-system-ca'] = true;
  const warnings = variable('NODE_REDIRECT_WARNINGS');
  if (warnings && !options['--redirect-warnings']) options['--redirect-warnings'] = warnings;
}

/** Which script of `lib/` begins, from `StartExecution`. */
function chooseMain(): string {
  const { options, argv } = environment;
  const first = argv[1];
  if (ownStart()) return 'worker_thread';
  if (first === 'inspect') return 'inspect';
  if (options['--help']) return 'print_help';
  if (options['--prof-process']) return 'prof_process';
  if (options['--check']) return 'check_syntax';
  if (options['--test']) return 'test_runner';
  if (options['--watch']) return 'watch_mode';
  if (options['[has_eval_string]'] && !options['--interactive']) return 'eval_string';
  if (first && first !== '-' && !options['--interactive']) return 'run_main_module';
  if (options['--interactive'] || isTerminal(0)) return 'repl';
  return 'eval_stdin';
}

/** What `run_main_module` and the loader for CommonJS do, without a file. */
function runLoaded({ file, run: act }: LoadedProgram): void {
  const { prepareMainThreadExecution, markBootstrapComplete } = environment.requireBuiltin('internal/process/pre_execution');
  prepareMainThreadExecution(false);
  markBootstrapComplete();
  const { Module } = environment.requireBuiltin('internal/modules/cjs/loader');
  const module = new Module(file, null);
  const folder = file.slice(0, file.lastIndexOf('/'));
  module.filename = file;
  module.paths = Module._nodeModulePaths(folder);
  act.call(module.exports, module.exports, Module.createRequire(file), module, file, folder);
  module.loaded = true;
}

/** Runs the program. From here on, everything happens in the event loop. */
export function start(): void {
  readOptions();
  if (environment.options['--version']) {
    writeAll(1, `${description.version}\n`);
    exit(0);
  }
  if (!ownStart()) offerInspector();
  run(() => {
    markLoopStart();
    const { main } = environment.program;
    enterScope(1, 0, environment.process, undefined, () => (main ? runLoaded(main) : runBuiltin(`internal/main/${chooseMain()}`)));
  });
}
