// Bindings that have little to do here, because the browser owns what they are about.

import { bytes } from '../door.ts';
import { description, environment, symbols } from '../environment.ts';
import { codedError, errorName, errorText } from '../failures.ts';
import { HandleWrap } from '../handle.ts';
import { variable } from '../variables.ts';
import { makeMissing } from './missing.ts';

const nothing = () => {};

/** Like `navigator.language` in Node: what the container says, and not what the browser prefers. */
function defaultLocale(): string {
  const wanted = variable('LC_ALL') || variable('LC_MESSAGES') || variable('LANG') || '';
  const name = wanted.split('.')[0]!.replaceAll('_', '-');
  return /^[a-z]{2,3}(-[\w-]+)?$/i.test(name) ? name : 'en-US';
}

export const makeConfig = () => ({
  isDebugBuild: false,
  openSSLIsBoringSSL: false,
  hasOpenSSL: true,
  fipsMode: false,
  hasIntl: true,
  hasTracing: true,
  hasNodeOptions: true,
  // Node sets up nothing for it when it starts. After that, `node:inspector` loads: see `offerInspector`.
  hasInspector: false,
  noBrowserGlobals: false,
  bits: 64,
  getDefaultLocale: defaultLocale,
});

/** As in Node, nobody finds anything in the constants that comes from the prototype of all objects. */
function bare(values: object): object {
  return Object.setPrototypeOf(Object.fromEntries(Object.entries(values).map(([name, value]) => [name, value && typeof value === 'object' ? bare(value) : value])), null);
}

export const makeConstants = () => bare(description.constants);
export const makeSymbols = () => symbols;

export const makeUv = () => ({
  ...description.bindings.uv,
  errname: errorName,
  getErrorMap: () => new Map(description.errors.map(([number, name]) => [number, [name, errorText(number as number)]])),
});

class CategorySet {
  enable(): void {}
  disable(): void {}
}

const traceStates = new Map<string, Uint8Array>();

export const makeTraceEvents = () => ({
  hasAgent: () => true,
  getEnabledCategories: () => undefined,
  setTraceCategoryStateUpdateHandler: nothing,
  getCategoryEnabledBuffer(category: string) {
    const state = traceStates.get(category) ?? new Uint8Array(1);
    traceStates.set(category, state);
    return state;
  },
  CategorySet,
  isTraceCategoryEnabled: () => false,
  trace: nothing,
});

export const makeSnapshot = () => ({
  runEmbedderPreload: nothing,
  compileSerializeMain: nothing,
  setSerializeCallback: nothing,
  setDeserializeCallback: nothing,
  setDeserializeMainFunction: nothing,
  anonymousMainPath: '__node_anonymous_main',
  isBuildingSnapshotBuffer: new Uint8Array(1),
});

/** The container is what limits the program. */
export const makePermission = () => ({ has: () => true, drop: nothing });

export function makeReport() {
  const settings: Record<string, unknown> = {
    Compact: false, ExcludeNetwork: false, ExcludeEnv: false, Directory: '', Filename: '', Signal: 'SIGUSR2',
  };
  const triggers: Record<string, boolean> = { FatalError: false, Signal: false, UncaughtException: false };
  const access = Object.keys(settings).flatMap((name) => [
    [`get${name}`, () => settings[name]],
    [`set${name}`, (value: unknown) => { settings[name] = value; }],
  ]);
  const reports = Object.keys(triggers).flatMap((name) => [
    [`shouldReportOn${name}`, () => triggers[name]],
    [`setReportOn${name}`, (value: boolean) => { triggers[name] = value; }],
  ]);
  return {
    ...Object.fromEntries([...access, ...reports]),
    writeReport: () => '',
    getReport: () => JSON.stringify({ header: { event: 'JavaScript API', nodejsVersion: description.version } }),
  };
}

/** Many programs load `node:inspector` without ever using it. The browser does not let a page debug itself. */
export function offerInspector(): void {
  environment.internalBinding('config').hasInspector = true;
  // V8 adds these to the console of Node.
  Object.assign(environment.requireBuiltin('internal/console/global'), {
    context: () => ({}),
    createTask: () => ({ run: (act: () => unknown) => act() }),
    profile: () => {},
    profileEnd: () => {},
    timeStamp: () => {},
  });
}

class Connection {
  constructor() {
    throw codedError(Error, 'ERR_INSPECTOR_NOT_AVAILABLE', 'Inspector is not available');
  }
}

export const makeInspector = () => ({
  Connection,
  MainThreadConnection: Connection,
  open: () => new Connection(),
  url: nothing,
  waitForDebugger: () => false,
  emitProtocolEvent: nothing,
  isEnabled: () => false,
  setConsoleExtensionInstaller: nothing,
  registerAsyncHook: nothing,
  setupNetworkTracking: nothing,
  consoleCall: nothing,
  // Not the one of the browser: what a program says there would look as if the page had said it.
  console: {},
});

const heap = description.bindings.v8;
const HEAP_LIMIT = 2 ** 32;

/** Numbers that fit to `process.memoryUsage()`. The browser keeps the true ones for itself. */
export const makeV8 = () => {
  const heapStatisticsBuffer = new Float64Array(14);
  return {
    ...heap,
    kHeapSpaces: description.heapSpaces,
    detailLevel: { DETAILED: 0, BRIEF: 1 },
    heapStatisticsBuffer,
    heapCodeStatisticsBuffer: new Float64Array(4),
    heapSpaceStatisticsBuffer: new Float64Array(4),
    cachedDataVersionTag: () => 0,
    setHeapSnapshotNearHeapLimit: nothing,
    updateHeapStatisticsBuffer() {
      heapStatisticsBuffer[heap.kTotalHeapSizeIndex] = 32 * 2 ** 20;
      heapStatisticsBuffer[heap.kTotalPhysicalSizeIndex] = 32 * 2 ** 20;
      heapStatisticsBuffer[heap.kTotalAvailableSize] = HEAP_LIMIT;
      heapStatisticsBuffer[heap.kUsedHeapSizeIndex] = 24 * 2 ** 20;
      heapStatisticsBuffer[heap.kHeapSizeLimitIndex] = HEAP_LIMIT;
      heapStatisticsBuffer[heap.kExternalMemoryIndex] = bytes.length;
      heapStatisticsBuffer[heap.kNumberOfNativeContextsIndex] = 1;
    },
    updateHeapCodeStatisticsBuffer: nothing,
    updateHeapSpaceStatisticsBuffer: nothing,
    getCppHeapStatistics: () => ({}),
    setFlagsFromString: nothing,
    startCpuProfile: nothing,
    stopCpuProfile: nothing,
    isStringOneByteRepresentation: (text: string) => !/[^\0-\xff]/.test(text),
    getHashSeed: () => 0,
    GCProfiler: class GCProfiler {
      start(): void {}
      stop(): string {
        return '{"version":1,"startTime":0,"statistics":[],"endTime":0}';
      }
    },
  };
};

const noSnapshot = () => {
  throw codedError(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', "The browser's engine does not give snapshots of its heap");
};

export const makeHeapUtils = () => ({
  buildEmbedderGraph: () => [],
  triggerHeapSnapshot: noSnapshot,
  createHeapSnapshotStream: noSnapshot,
});

export const makeWasmWebApi = () => ({ setImplementation: nothing });

/** Whether a program is a single file. */
export const makeSea = () => ({
  isSea: () => false,
  isExperimentalSeaWarningNeeded: () => false,
  getAsset: nothing,
  getAssetKeys: () => [],
});

/** Nobody measures which code has run. */
export const makeProfiler = () => ({
  setCoverageDirectory: nothing, setSourceMapCacheGetter: nothing, takeCoverage: nothing, stopCoverage: nothing,
  startCoverage: nothing,
});

/** `node:http2` loads, but nobody has written the protocol yet. */
export const makeHttp2 = () => ({ ...makeMissing('http2'), setCallbackFunctions: nothing });

export const makeWatchdog = () => ({
  TraceSigintWatchdog: class TraceSigintWatchdog extends HandleWrap {
    constructor() {
      super('SIGINTWATCHDOG');
    }
    start(): void {}
    stop(): void {}
  },
});

const channels = new Uint32Array(1024);

export const makeDiagnostics = () => ({
  subscribers: channels,
  notifyChannelActive: nothing,
  notifyChannelInactive: nothing,
  /** Our side never publishes anything, so no channel needs to be linked. */
  linkNativeChannel: nothing,
});
