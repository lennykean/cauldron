// Runs in the real Node, with --expose-internals, and writes down what its own JavaScript gets from the
// C++ side as plain data: constants, options, errors. With the version of source.sh:
//   docker run --rm -i node:24.24.0 node --expose-internals - < scripts/describe.cjs > data/node-24.json
'use strict';
const { types } = require('util');
const { internalBinding } = require('internal/test/binding');

/** Values as JSON knows them, with sizes that JSON does not know as text. */
const plain = (value) => {
  if (typeof value === 'bigint') return { bigint: String(value) };
  // Node's own maps have another prototype.
  if (types.isMap(value)) return { map: [...Map.prototype.entries.call(value)].map(([key, item]) => [plain(key), plain(item)]) };
  if (Array.isArray(value)) return value.map(plain);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
};
/** Only what is a number or a text: constants among functions and classes. */
const constantsOf = (binding) =>
  Object.fromEntries(Object.entries(binding).filter(([, value]) => ['number', 'string'].includes(typeof value)));

const names = `async_wrap buffer cares_wrap contextify crypto encoding_binding errors fs http2 http_parser icu
  messaging modules module_wrap os performance pipe_wrap process_wrap serdes stream_wrap string_decoder symbols
  task_queue tcp_wrap timers tls_wrap tty_wrap types udp_wrap url util uv v8 worker zlib`.split(/\s+/);
const util = internalBinding('util');
const performanceBinding = internalBinding('performance');
const crypto = internalBinding('crypto');
const { methods, allMethods } = internalBinding('http_parser');
const options = internalBinding('options');

process.stdout.write(JSON.stringify({
  version: process.version,
  versions: process.versions,
  release: process.release,
  features: Object.fromEntries(Object.entries(process.features)),
  config: process.config,
  builtins: internalBinding('builtins').builtinIds,
  bindings: Object.fromEntries(names.map((name) => [name, constantsOf(internalBinding(name))])),
  /** What each binding has, by the type of it. For finding out what is still missing. */
  shapes: Object.fromEntries([...names, 'blob', 'block_list', 'builtins', 'cjs_lexer', 'credentials', 'fs_dir',
    'fs_event_wrap', 'heap_utils', 'inspector', 'js_stream', 'mksnapshot', 'permission', 'process_methods', 'report',
    'signal_wrap', 'spawn_sync', 'stream_pipe', 'trace_events', 'url_pattern', 'wasm_web_api', 'watchdog', 'config',
    'constants', 'options', 'diagnostics_channel', 'sea', 'locks']
    .map((name) => {
      let binding;
      try { binding = internalBinding(name); } catch { return [name, null]; }
      return [name, Object.fromEntries(Reflect.ownKeys(binding).map((key) => {
        let value;
        try { value = binding[key]; } catch { return [String(key), 'throws']; }
        const type = typeof value === 'function' && value.prototype && Reflect.ownKeys(value.prototype).length > 1
          ? `class ${Reflect.ownKeys(value.prototype).filter((k) => k !== 'constructor').map(String).join(' ')}`
          : ArrayBuffer.isView(value) ? `${value.constructor.name}(${value.length})` : typeof value;
        return [String(key), type];
      }))];
    })),
  constants: plain(internalBinding('constants')),
  errors: [...internalBinding('uv').getErrorMap()].map(([number, [name, text]]) => [number, name, text]),
  options: plain(options.getCLIOptionsInfo()),
  // Only this script needs the internals.
  optionValues: { ...plain(options.getCLIOptionsValues()), '--expose-internals': false, '--no-expose-internals': true, '--warnings': true, '--no-warnings': false },
  optionTypes: plain(options.types),
  envSettings: plain(options.envSettings),
  embedder: plain(options.getEmbedderOptions()),
  configuration: plain({ ...internalBinding('config'), getDefaultLocale: undefined }),
  exitCodes: plain(internalBinding('errors').exitCodes),
  promiseRejectEvents: plain(internalBinding('task_queue').promiseRejectEvents),
  performance: plain(performanceBinding.constants),
  utilConstants: plain(util.constants),
  privateSymbols: Object.keys(util.privateSymbols),
  symbols: Object.fromEntries(Object.entries(internalBinding('symbols')).map(([key, symbol]) => [key, symbol.description])),
  asyncWrap: { constants: plain(internalBinding('async_wrap').constants), Providers: plain(internalBinding('async_wrap').Providers) },
  serdes: Object.getOwnPropertyNames(internalBinding('serdes').Serializer.prototype),
  tcp: plain(internalBinding('tcp_wrap').constants),
  pipe: plain(internalBinding('pipe_wrap').constants),
  udp: plain(internalBinding('udp_wrap').constants),
  process: plain(internalBinding('process_wrap').constants),
  contextify: plain(internalBinding('contextify').constants),
  modules: { cachedCodeTypes: plain(internalBinding('modules').cachedCodeTypes), compileCacheStatus: plain(internalBinding('modules').compileCacheStatus) },
  http: { methods, allMethods },
  http2: { constants: plain(internalBinding('http2').constants) },
  stringDecoder: internalBinding('string_decoder').encodings,
  heapSpaces: internalBinding('v8').kHeapSpaces,
  crypto: { hashes: crypto.getHashes(), ciphers: crypto.getCiphers?.(), sslCiphers: crypto.getSSLCiphers(), curves: crypto.getCurves() },
  globals: Object.getOwnPropertyNames(globalThis),
  processKeys: Reflect.ownKeys(process).map(String),
}));
