// `require`, with Node's rules: https://nodejs.org/api/modules.html#all-together
//
// Files are found and read at once, and run as functions. ES modules cannot be loaded.

export interface ModuleFiles {
  /** What is at the end of all links, and where that is. Undefined if nothing is there. */
  find(path: string): { path: string; isFile: boolean } | undefined;
  read(path: string): string;
}

export interface LoaderOptions {
  files: ModuleFiles;
  /** Node's own modules. They also have the names that begin with `node:`. */
  builtins: Record<string, unknown>;
}

export interface Module {
  id: string;
  filename: string;
  path: string;
  exports: any;
  loaded: boolean;
  children: Module[];
  paths: string[];
  parent: Module | undefined;
  require: Require;
}

export interface Require {
  (name: string): any;
  resolve: ((name: string, options?: { paths?: string[] }) => string) & { paths(name: string): string[] | null };
  cache: Record<string, Module>;
  main: Module | undefined;
  extensions: Record<string, unknown>;
}

interface PackageJson {
  name?: string;
  main?: string;
  type?: string;
  exports?: Exports;
  imports?: Record<string, Exports>;
}
type Exports = string | null | Exports[] | { [key: string]: Exports };

const CONDITIONS = ['node', 'require', 'module-sync', 'default'];
const ENDINGS = ['.js', '.json', '.cjs'];

export class Loader {
  readonly #files: ModuleFiles;
  readonly #builtins: ReadonlyMap<string, unknown>;
  readonly #cache: Record<string, Module> = Object.create(null);
  /** A missing one is null. */
  readonly #packages = new Map<string, PackageJson | null>();
  #main: Module | undefined;

  constructor({ files, builtins }: LoaderOptions) {
    this.#files = files;
    const own = { createRequire: (from: string | URL) => this.createRequire(from), builtinModules: Object.keys(builtins), isBuiltin: (name: string) => this.isBuiltin(name) };
    this.#builtins = new Map(Object.entries({ ...builtins, module: Object.assign(function Module() {}, own, { Module: own }) }));
  }

  isBuiltin(name: string): boolean {
    return this.#builtins.has(name.replace(/^node:/, ''));
  }

  /** Runs a file as the program itself. */
  runMain(path: string): unknown {
    return this.#load(this.resolve(path, '/'), undefined).exports;
  }

  /** A `require` for the file at this path or URL. */
  createRequire(from: string | URL): Require {
    const text = String(from);
    const path = text.startsWith('file:') ? decodeURIComponent(new URL(text).pathname) : text;
    return this.#module(path, undefined).require;
  }

  /** The file or the built-in module that a name stands for in a folder. */
  resolve(name: string, folder: string): string {
    if (this.isBuiltin(name)) return name;
    const found = this.#find(name, folder);
    if (!found) throw Object.assign(new Error(`Cannot find module '${name}'\nRequire stack:\n- ${folder}`), { code: 'MODULE_NOT_FOUND', requireStack: [folder] });
    return found;
  }

  #find(name: string, folder: string): string | undefined {
    if (name.startsWith('/')) return this.#fileOrFolder(name);
    if (/^\.\.?(\/|$)/.test(name)) return this.#fileOrFolder(join(folder, name));
    if (name.startsWith('#')) return this.#import(name, folder);
    return this.#self(name, folder) ?? this.#inNodeModules(name, folder);
  }

  #fileOrFolder(path: string): string | undefined {
    return (path.endsWith('/') ? undefined : this.#file(path)) ?? this.#folder(path);
  }

  #file(path: string): string | undefined {
    for (const ending of ['', ...ENDINGS]) {
      const found = this.#files.find(path + ending);
      if (found?.isFile) return found.path;
    }
    return undefined;
  }

  #folder(path: string): string | undefined {
    const main = this.#package(path)?.main;
    const wanted = main ? join(path, main) : undefined;
    return (wanted && (this.#file(wanted) ?? this.#file(`${wanted}/index`))) ?? this.#file(`${path === '/' ? '' : path}/index`);
  }

  #package(folder: string): PackageJson | undefined {
    let known = this.#packages.get(folder);
    if (known === undefined) {
      const found = this.#files.find(`${folder}/package.json`);
      known = found?.isFile ? parse(this.#files.read(found.path), found.path) : null;
      // Somebody could install it later.
      if (known) this.#packages.set(folder, known);
    }
    return known ?? undefined;
  }

  /** The nearest package around a folder. */
  #scope(folder: string): { folder: string; about: PackageJson } | undefined {
    for (const above of upwards(folder)) {
      if (above.endsWith('/node_modules')) return undefined;
      const about = this.#package(above);
      if (about) return { folder: above, about };
    }
    return undefined;
  }

  /** A package can use its own name. */
  #self(name: string, folder: string): string | undefined {
    const scope = this.#scope(folder);
    const [own, inside] = split(name);
    return scope?.about.exports && scope.about.name === own ? this.#exported(scope.folder, scope.about.exports, inside, name) : undefined;
  }

  /** Names that begin with `#` are in the package's own `imports`. */
  #import(name: string, folder: string): string | undefined {
    const scope = this.#scope(folder);
    const target = scope?.about.imports && match(scope.about.imports, name);
    if (!scope || !target) return undefined;
    return target.startsWith('./') ? this.#file(join(scope.folder, target)) : this.resolve(target, scope.folder);
  }

  #inNodeModules(name: string, folder: string): string | undefined {
    const [own, inside] = split(name);
    for (const modules of modulePaths(folder)) {
      const exports = this.#package(`${modules}/${own}`)?.exports;
      const found = exports ? this.#exported(`${modules}/${own}`, exports, inside, name) : this.#fileOrFolder(`${modules}/${name}`);
      if (found) return found;
    }
    return undefined;
  }

  /** `inside` is `.` for the package itself, and `./file` for something in it. */
  #exported(folder: string, exports: Exports, inside: string, name: string): string {
    const isMap = typeof exports === 'object' && exports !== null && !Array.isArray(exports) && Object.keys(exports).some((key) => key.startsWith('.'));
    const target = match(isMap ? (exports as Record<string, Exports>) : { '.': exports }, inside);
    const found = target && this.#files.find(join(folder, target));
    if (found && found.isFile) return found.path;
    throw Object.assign(new Error(`Package subpath '${inside}' is not defined by "exports" in ${folder}/package.json, for '${name}'`), { code: target ? 'MODULE_NOT_FOUND' : 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  }

  #module(path: string, parent: Module | undefined): Module {
    const folder = dirname(path);
    const load = (name: string): any => {
      if (this.isBuiltin(name)) return this.#builtins.get(name.replace(/^node:/, ''));
      if (name.startsWith('node:')) throw Object.assign(new Error(`No such built-in module: ${name}`), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
      const found = this.resolve(name, folder);
      // `imports` of a package can lead to a built-in module.
      return this.isBuiltin(found) ? load(found) : this.#load(found, module).exports;
    };
    const resolve = (name: string, options?: { paths?: string[] }) => {
      if (!options?.paths) return this.resolve(name, folder);
      for (const path of options.paths) {
        const found = this.#find(name, path);
        if (found) return found;
      }
      return this.resolve(name, options.paths[0] ?? folder);
    };
    const paths = (name: string) => (this.isBuiltin(name) ? null : modulePaths(folder));
    const module = { id: path, filename: path, path: folder, exports: {}, loaded: false, children: [], paths: modulePaths(folder), parent } as unknown as Module;
    this.#main ??= module;
    module.require = Object.assign(load, { resolve: Object.assign(resolve, { paths }), cache: this.#cache, main: this.#main, extensions: { '.js': true, '.json': true } });
    return module;
  }

  #load(path: string, parent: Module | undefined): Module {
    const known = this.#cache[path];
    if (known) return known;
    const module = this.#module(path, parent);
    this.#cache[path] = module;
    parent?.children.push(module);
    try {
      this.#run(module);
    } catch (error) {
      delete this.#cache[path];
      throw error;
    }
    module.loaded = true;
    return module;
  }

  #run(module: Module): void {
    const { filename, path } = module;
    const text = this.#files.read(filename).replace(/^\uFEFF/, '');
    if (filename.endsWith('.json')) {
      module.exports = JSON.parse(text);
      return;
    }
    if (filename.endsWith('.node')) throw Object.assign(new Error(`${filename} is a program for a processor, and cannot run in the page`), { code: 'ERR_DLOPEN_FAILED' });
    if (filename.endsWith('.mjs') || (filename.endsWith('.js') && this.#scope(path)?.about.type === 'module')) {
      throw Object.assign(new Error(`require() of ES Module ${filename} not supported.`), { code: 'ERR_REQUIRE_ESM' });
    }
    const code = text.replace(/^#!.*/, '');
    // The line break is for a comment at the end. The name makes stacks and the debugger show the file.
    const run = (0, eval)(`(function (exports, require, module, __filename, __dirname) {${code}\n})\n//# sourceURL=file://${encodeURI(filename)}`);
    run.call(module.exports, module.exports, module.require, module, filename, path);
  }
}

function parse(text: string, path: string): PackageJson {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw Object.assign(new Error(`Error parsing ${path}: ${(error as Error).message}`), { path, cause: error });
  }
}

/** The path for a name in `exports` or `imports`. Undefined if there is none. */
function match(map: Record<string, Exports>, name: string): string | undefined {
  if (name in map && !name.includes('*')) return choose(map[name]!, '');
  const patterns = Object.keys(map).filter((key) => {
    const [start, end] = key.split('*') as [string, string | undefined];
    return end !== undefined && name !== start && name.startsWith(start) && name.endsWith(end) && name.length >= key.length;
  });
  // The one with the longest text before the star is the right one.
  const [best] = patterns.sort((one, other) => other.indexOf('*') - one.indexOf('*') || other.length - one.length);
  if (!best) return undefined;
  const [start, end] = best.split('*') as [string, string];
  return choose(map[best]!, name.slice(start.length, name.length - end.length));
}

function choose(target: Exports, star: string): string | undefined {
  if (typeof target === 'string') return target.replaceAll('*', star);
  if (target === null) return undefined;
  if (Array.isArray(target)) {
    for (const one of target) {
      const found = choose(one, star);
      if (found) return found;
    }
    return undefined;
  }
  for (const [condition, inner] of Object.entries(target)) {
    if (!CONDITIONS.includes(condition)) continue;
    const found = choose(inner, star);
    if (found) return found;
    if (inner === null) return undefined;
  }
  return undefined;
}

/** `@scope/name/file` as `['@scope/name', './file']`, and `name` as `['name', '.']` */
function split(name: string): [string, string] {
  const [own] = /^(?:@[^/]+\/)?[^/]+/.exec(name) ?? [name];
  return [own, `.${name.slice(own.length)}`];
}

function modulePaths(folder: string): string[] {
  return [...upwards(folder)].filter((path) => !path.endsWith('/node_modules')).map((path) => `${path === '/' ? '' : path}/node_modules`);
}

function* upwards(folder: string): Generator<string> {
  let path = folder;
  yield path;
  while (path !== '/') yield (path = dirname(path));
}

const dirname = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';

function join(folder: string, name: string): string {
  const way: string[] = [];
  for (const part of `${folder}/${name}`.split('/')) {
    if (part === '..') way.pop();
    else if (part && part !== '.') way.push(part);
  }
  return `/${way.join('/')}`;
}
