// Settings for rolldown that let code for Node run in the page, with the modules in src/modules. An extension for
// VS Code's desktop version can be bundled like this, without a change in its code.

import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import type { InputOptions, Plugin } from 'rolldown';

const folder = join(import.meta.dirname, 'src/modules');
const { resolve: find } = createRequire(import.meta.url);

/** The file for each of Node's modules. Those that code takes for a class or a function are CommonJS. */
const modules: Record<string, string> = {
  assert: 'assert.cjs',
  buffer: 'buffer.cjs',
  child_process: 'child_process.ts',
  constants: 'constants.ts',
  crypto: 'crypto.ts',
  diagnostics_channel: 'diagnostics_channel.ts',
  dns: 'dns.ts',
  'dns/promises': 'dns-promises.ts',
  events: 'events.cjs',
  fs: 'fs.ts',
  'fs/promises': 'fs-promises.ts',
  http: 'http.ts',
  http2: 'http2.ts',
  https: 'https.ts',
  inspector: 'inspector.ts',
  net: 'net.ts',
  os: 'os.ts',
  path: 'path.cjs',
  perf_hooks: 'perf_hooks.ts',
  process: 'process.cjs',
  querystring: 'querystring.ts',
  readline: 'readline.ts',
  stream: 'stream.cjs',
  'stream/promises': 'stream-promises.ts',
  string_decoder: find('string_decoder/'),
  timers: 'timers.ts',
  'timers/promises': 'timers-promises.ts',
  tls: 'tls.ts',
  url: 'url.ts',
  util: 'util.cjs',
  worker_threads: 'worker_threads.ts',
  zlib: 'zlib.ts',
};

/** The packages that some of these files start from. They have the names of Node's modules, too. */
const packages: Record<string, string> = {
  'buffer-of-npm': find('buffer/'),
  'events-of-npm': find('events/'),
  'util-of-npm': find('util/'),
};

const globals = join(import.meta.dirname, 'src/globals.ts');
const names = ['Buffer', 'process', 'global', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval', 'clearImmediate'];

export interface NodeApiOptions {
  /** The scripts for worker threads that the code has, by their names. */
  workers?: Record<string, string>;
}

/** Each script becomes a function that gets its own `require`, because each thread has a `worker_threads` of its own. */
function workersModule(workers: Record<string, string>): string {
  // `require` can have another name in minified code.
  const isUsed = (name: string) => Object.values(workers).some((text) => text.includes(`("${name}")`));
  const known = Object.keys(modules).flatMap((name) => [name, `node:${name}`]).filter(isUsed).map((name) => `${JSON.stringify(name)}: () => require(${JSON.stringify(name)})`);
  const scripts = Object.entries(workers).map(([name, text]) => `${JSON.stringify(name)}(require) {\nconst module = { exports: {} };\nconst exports = module.exports;\n${text}\n}`);
  return `const modules = {\n${known.join(',\n')}\n};\nexport const workers = {\n${scripts.join(',\n')}\n};\nexport const requireModule = (name) => modules[name]();\n`;
}

/** `external` modules stay out: `vscode`, and what the code can do without. */
export function nodeApi({ workers = {} }: NodeApiOptions = {}): Pick<InputOptions, 'platform' | 'plugins' | 'transform'> {
  const plugin: Plugin = {
    name: 'node-api',
    resolveId(name) {
      const module = modules[name.replace(/^node:/, '')];
      // One of them is a package, with an absolute path.
      if (module) return resolve(folder, module);
      return packages[name] ?? (name === 'node-api:workers' ? '\0node-api:workers' : undefined);
    },
    load(id) {
      return id === '\0node-api:workers' ? { code: workersModule(workers), moduleType: 'js' } : undefined;
    },
  };
  return {
    platform: 'browser',
    plugins: [plugin],
    transform: { inject: Object.fromEntries(names.map((name) => [name, [globals, name] as [string, string]])) },
  };
}
