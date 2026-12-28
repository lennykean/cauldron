// `internalBinding('modules')`: the descriptions of packages. node_modules.cc.

import { description } from '../environment.ts';
import { codedError, errorText } from '../failures.ts';
import * as files from '../files.ts';
import { NativeURL } from '../natives.ts';
import { decodeUtf8 } from '../text.ts';

/** The order in which lib/internal/modules/package_json_reader.js expects the parts. */
type Package = [
  name: string | undefined, main: string | undefined, type: string, imports: string | undefined,
  exports: string | undefined, path: string,
];

const packages = new Map<string, Package | undefined>();

/** Objects and lists become JSON again, because the reader parses them only if somebody asks. */
const plain = (value: unknown): string | undefined =>
  (typeof value === 'string' ? value : typeof value === 'object' && value !== null ? JSON.stringify(value) : undefined);

function parsePackage(path: string, text: string): Package | undefined {
  let content: Record<string, unknown>;
  try {
    content = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return undefined;
  }
  if (typeof content !== 'object' || content === null || Array.isArray(content)) return undefined;
  const { name, main, type, imports, exports } = content;
  if (name !== undefined && typeof name !== 'string') return undefined;
  if (type !== undefined && typeof type !== 'string') return undefined;
  return [
    name, typeof main === 'string' ? main : undefined, type === 'commonjs' || type === 'module' ? type : 'none',
    plain(imports), plain(exports), path,
  ];
}

/** Who wants to know, for the message of an error. */
interface Asker {
  base: string | undefined;
  specifier: string | undefined;
}

function readPackage(path: string, asker?: Asker): Package | undefined {
  if (packages.has(path)) return packages.get(path);
  const content = files.readFile(path);
  if (typeof content === 'number') {
    if (content !== -2 && content !== -20 && content !== -21) {
      throw codedError(Error, 'ERR_INVALID_PACKAGE_CONFIG', `Cannot read package config ${path}: ${errorText(content)}.`);
    }
    packages.set(path, undefined);
    return undefined;
  }
  const found = parsePackage(path, decodeUtf8(content, 0, content.length));
  if (!found) {
    const from = asker?.base === undefined ? ''
      : ` while importing "${asker.specifier}" from ${decodeURIComponent(new NativeURL(asker.base).pathname)}`;
    throw codedError(Error, 'ERR_INVALID_PACKAGE_CONFIG', `Invalid package config ${path}${from}.`);
  }
  packages.set(path, found);
  return found;
}

/** The description that a file belongs to: the next one above it, but not beyond a folder of packages. */
function findParent(path: string): Package | undefined {
  let folder = path.slice(0, path.lastIndexOf('/'));
  while (folder) {
    if (folder.endsWith('/node_modules')) return undefined;
    const found = readPackage(`${folder}/package.json`);
    if (found) return found;
    folder = folder.slice(0, folder.lastIndexOf('/'));
  }
  return undefined;
}

/** The same for an address. Returns where the last one would have been if there is none. */
function findScope(url: string): Package | string {
  let path: string;
  try {
    const { protocol, pathname } = new NativeURL(url);
    path = protocol === 'file:' ? decodeURIComponent(pathname) : pathname;
  } catch {
    return url;
  }
  let folder = path.slice(0, path.lastIndexOf('/'));
  for (;;) {
    const place = `${folder}/package.json`;
    if (folder.endsWith('/node_modules')) return place;
    const found = readPackage(place);
    if (found) return found;
    if (!folder) return place;
    folder = folder.slice(0, folder.lastIndexOf('/'));
  }
}

/** Defines values that are worked out when somebody asks for the first time. */
function defineLazy(object: object, name: string, make: () => string): void {
  Object.defineProperty(object, name, {
    configurable: true,
    enumerable: true,
    get() {
      const value = make();
      Object.defineProperty(object, name, { value, writable: true, enumerable: true, configurable: true });
      return value;
    },
    set(value) {
      Object.defineProperty(object, name, { value, writable: true, enumerable: true, configurable: true });
    },
  });
}

export const makeModules = () => ({
  readPackageJSON: (path: string, isEsm: boolean, base?: string, specifier?: string) =>
    readPackage(path, isEsm && base?.startsWith('file:') ? { base, specifier } : undefined),
  getNearestParentPackageJSON: findParent,
  getNearestParentPackageJSONType: (path: string) => findParent(path)?.[2],
  getPackageScopeConfig: findScope,
  getPackageType(url: string) {
    const found = findScope(url);
    return typeof found === 'string' || found[2] === 'none' ? undefined : found[2];
  },
  // The browser does not give compiled code away, so there is nothing to keep.
  enableCompileCache: () => [COMPILE_CACHE_DISABLED],
  getCompileCacheDir: () => undefined,
  flushCompileCache() {},
  getCompileCacheEntry: () => undefined,
  saveCompileCacheEntry() {},
  setLazyPathHelpers(meta: object, url: string) {
    const path = () => decodeURIComponent(new NativeURL(url).pathname);
    defineLazy(meta, 'dirname', () => path().replace(/\/[^/]*$/, '') || '/');
    defineLazy(meta, 'filename', path);
  },
  compileCacheStatus: description.modules.compileCacheStatus,
  cachedCodeTypes: description.modules.cachedCodeTypes,
  moduleFormats: { kCommonJS: 0, kModule: 1 },
});

const COMPILE_CACHE_DISABLED = description.modules.compileCacheStatus.indexOf('DISABLED');
