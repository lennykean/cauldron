// All bindings by their names. They are made when somebody asks for the first time.

import { environment } from '../environment.ts';
import { makeOptions } from '../options.ts';
import { makeBlob } from './blob.ts';
import { makeBlockList } from './block_list.ts';
import { makeBuffer, makeStringDecoder } from './buffer.ts';
import { makeBuiltins } from './builtins.ts';
import { makeCares } from './cares_wrap.ts';
import { makeCjsLexer } from './cjs_lexer.ts';
import { makeContextify } from './contextify.ts';
import { makeCrypto } from './crypto.ts';
import { makeErrors } from './errors.ts';
import { makeFs, makeFsDir } from './fs.ts';
import { makeHttpParser } from './http_parser.ts';
import { makeJsStream } from './js_stream.ts';
import { makeMessaging } from './messages.ts';
import { makeMissing } from './missing.ts';
import { makeModuleWrap } from './module_wrap.ts';
import { makeModules } from './modules.ts';
import { makePerformance } from './performance.ts';
import { makeCredentials, makeOs, makeProcessMethods } from './process.ts';
import { makeProcessWrap, makeSignalWrap, makeSpawnSync } from './processes.ts';
import { makeAsyncContextFrame, makeAsyncWrap, makeTaskQueue, makeTimers } from './queues.ts';
import {
  makeConfig, makeConstants, makeDiagnostics, makeHeapUtils, makeHttp2, makeInspector, makePermission, makeProfiler, makeReport, makeSea,
  makeSnapshot, makeSymbols, makeTraceEvents, makeUv, makeV8, makeWasmWebApi, makeWatchdog,
} from './small.ts';
import { makeSerdes } from './serdes.ts';
import { makePipe, makeStreamWrap, makeTcp, makeTty } from './streams.ts';
import { makeEncoding, makeIcu } from './texts.ts';
import { types } from './types.ts';
import { makeTlsWrap } from './tls_wrap.ts';
import { makeUrl } from './url.ts';
import { makeUtil } from './util.ts';
import { makeFsEvents } from './watchers.ts';
import { makeWorker } from './workers.ts';
import { makeZlib } from './zlib.ts';

const makers: Record<string, () => object> = {
  async_context_frame: makeAsyncContextFrame,
  async_wrap: makeAsyncWrap,
  blob: makeBlob,
  block_list: makeBlockList,
  buffer: makeBuffer,
  builtins: makeBuiltins,
  cares_wrap: makeCares,
  cjs_lexer: makeCjsLexer,
  config: makeConfig,
  constants: makeConstants,
  contextify: makeContextify,
  credentials: makeCredentials,
  crypto: makeCrypto,
  diagnostics_channel: makeDiagnostics,
  encoding_binding: makeEncoding,
  errors: makeErrors,
  fs: makeFs,
  fs_dir: makeFsDir,
  fs_event_wrap: makeFsEvents,
  heap_utils: makeHeapUtils,
  http2: makeHttp2,
  http_parser: makeHttpParser,
  icu: makeIcu,
  inspector: makeInspector,
  js_stream: makeJsStream,
  messaging: makeMessaging,
  mksnapshot: makeSnapshot,
  module_wrap: makeModuleWrap,
  modules: makeModules,
  options: () => makeOptions(() => environment.options),
  os: makeOs,
  performance: makePerformance,
  permission: makePermission,
  pipe_wrap: makePipe,
  process_methods: makeProcessMethods,
  process_wrap: makeProcessWrap,
  profiler: makeProfiler,
  report: makeReport,
  sea: makeSea,
  serdes: makeSerdes,
  signal_wrap: makeSignalWrap,
  spawn_sync: makeSpawnSync,
  stream_wrap: makeStreamWrap,
  string_decoder: makeStringDecoder,
  symbols: makeSymbols,
  task_queue: makeTaskQueue,
  tcp_wrap: makeTcp,
  timers: makeTimers,
  tls_wrap: makeTlsWrap,
  trace_events: makeTraceEvents,
  tty_wrap: makeTty,
  types: () => types,
  url: makeUrl,
  util: makeUtil,
  uv: makeUv,
  v8: makeV8,
  wasm_web_api: makeWasmWebApi,
  watchdog: makeWatchdog,
  worker: makeWorker,
  zlib: makeZlib,
};

export const makeBinding = (name: string): object => (makers[name] ?? (() => makeMissing(name)))();
