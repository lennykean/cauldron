// Python and Node.js commands in the stand-in. User scripts never run.

import { absolute } from '../files.ts';
import { REASONS, serveHttp, typeOf, type HttpResponse } from '../http.ts';
import { SIGNALS, type Main, type Process } from '../process.ts';
import { httpTime, parts } from './dates.ts';

const decoder = new TextDecoder();
const now = (process: Process) => process.container.kernel.clock.now();

async function cannotRun(process: Process, what: string): Promise<number> {
  await process.complain(`${process.name}: the stand-in for the machine cannot run ${what}.\n`);
  return 1;
}

export const python: Main = async (process) => {
  const version = process.env.PYTHON_VERSION ?? '3.13.11';
  const args = process.args.slice(1);
  if (args[0] === '--version' || args[0] === '-V') return void (await process.print(`Python ${version}\n`));
  process.memory = 9_000_000;
  await process.work(35);
  while (/^-[uBEISOb]+$/.test(args[0] ?? '')) args.shift();
  if (args[0] === '-m' && args[1] === 'http.server') return fileServer(process, Number(args[2] ?? 8000));
  const script = args[0];
  if (script === undefined && process.terminal) {
    await process.print(`Python ${version} (main) [GCC 15.2.0] on linux\nType "help", "copyright", "credits" or "license" for more information.\n`);
    for (;;) {
      await process.print('>>> ');
      const line = await process.read();
      if (!line || /^(exit|quit)\(\)/.test(decoder.decode(line))) return 0;
      if (line.length > 1) await process.print('The stand-in for the machine cannot run Python.\n');
    }
  }
  if (script === undefined) return 0;
  if (script.startsWith('-')) return cannotRun(process, 'Python code');
  const file = process.path(script);
  if (process.files.look(file)?.type !== 'file') {
    await process.complain(`python: can't open file '${file.replace('/./', '/')}': [Errno 2] No such file or directory\n`);
    return 2;
  }
  return cannotRun(process, script);
};

/** What Python's `BaseHTTPRequestHandler` adds to every answer. */
const pythonHeaders = (process: Process): [string, string][] => [['Server', `BaseHTTP/0.6 Python/${process.env.PYTHON_VERSION ?? '3.13.11'}`], ['Date', httpTime(now(process))]];

/** `python -m http.server` */
async function fileServer(process: Process, port: number): Promise<number> {
  process.memory = 18_200_000;
  await process.work(90);
  await process.print(`Serving HTTP on 0.0.0.0 port ${port} (http://0.0.0.0:${port}/) ...\n`);
  process.listen(port, async (socket) => {
    process.threads++;
    try {
      await serveHttp(socket, async ({ method, target, version }) => {
        const log = (text: string) => {
          const { day, monthName, year, clock } = parts(now(process));
          return process.complain(`${socket.remote.address} - - [${day}/${monthName}/${year} ${clock}] ${text}\n`);
        };
        await process.work(0.8);
        const response = method === 'GET' ? fileResponse(process, target) : { status: 501 };
        if (response.status >= 400) {
          const reason = response.status === 501 ? `Unsupported method ('${method}')` : REASONS[response.status];
          await log(`code ${response.status}, message ${reason}`);
          response.headers = [['Connection', 'close'], ['Content-Type', 'text/html;charset=utf-8']];
          response.body = `<!DOCTYPE HTML>\n<html lang="en">\n    <head>\n        <meta charset="utf-8">\n        <title>Error response</title>\n    </head>\n    <body>\n        <h1>Error response</h1>\n        <p>Error code: ${response.status}</p>\n        <p>Message: ${reason}.</p>\n    </body>\n</html>\n`;
        }
        await log(`"${method} ${target} HTTP/${version}" ${response.status} -`);
        return { ...response, headers: [...pythonHeaders(process), ...(response.headers ?? [])] };
      });
    } finally {
      process.threads--;
    }
  });
  return process.exit;
}

function fileResponse(process: Process, target: string): HttpResponse {
  const path = process.path(`.${decodeURIComponent(target.replace(/\?.*$/s, ''))}`);
  const node = process.files.look(path);
  const index = process.files.look(`${path}/index.html`);
  if (node?.type === 'file') return { status: 200, headers: [['Content-Type', typeOf(path)]], body: process.files.read(path) };
  if (index) return { status: 200, headers: [['Content-Type', 'text/html']], body: process.files.read(`${path}/index.html`) };
  if (node?.type !== 'directory') return { status: 404 };
  const names = process.files.list(path).map(({ name, node }) => `${name}${node.type === 'directory' ? '/' : ''}`);
  const title = `Directory listing for ${target}`;
  return { status: 200, headers: [['Content-Type', 'text/html; charset=utf-8']], body: `<!DOCTYPE HTML>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>${title}</title>\n</head>\n<body>\n<h1>${title}</h1>\n<hr>\n<ul>\n${names.map((name) => `<li><a href="${encodeURI(name)}">${name}</a></li>\n`).join('')}</ul>\n<hr>\n</body>\n</html>\n` };
}

export const node: Main = async (process) => {
  const args = process.args.slice(1);
  const version = `v${process.env.NODE_VERSION ?? '24.11.1'}`;
  if (args[0] === '--version' || args[0] === '-v') return void (await process.print(`${version}\n`));
  process.threads = 7;
  process.memory = 42_000_000;
  await process.work(45);
  if (args.some((arg) => /^(-e|-p|-pe|--eval|--print)$/.test(arg))) return cannotRun(process, 'JavaScript');
  const isWatching = args.includes('--watch');
  const script = args.find((arg) => !arg.startsWith('-'));
  if (script === undefined) {
    if (!process.terminal) return args.length > 0 ? cannotRun(process, 'JavaScript') : 0;
    await process.print(`Welcome to Node.js ${version}.\nType ".help" for more information.\n`);
    for (;;) {
      await process.print('> ');
      const line = await process.read();
      if (!line || /^\.exit/.test(decoder.decode(line))) return 0;
      if (line.length > 1) await process.print('The stand-in for the machine cannot run JavaScript.\n');
    }
  }
  if (isWatching) return watch(process, script);
  const file = process.path(script);
  if (process.files.look(file)?.type !== 'file') {
    await process.complain(`node:internal/modules/cjs/loader:1478\n  throw err;\n  ^\n\nError: Cannot find module '${file}'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1475:15) {\n  code: 'MODULE_NOT_FOUND',\n  requireStack: []\n}\n\nNode.js ${version}\n`);
    return 1;
  }
  return cannotRun(process, script);
};

/** `node --watch`: runs the script in another process, and starts it again when a file changes. */
async function watch(process: Process, script: string): Promise<number> {
  process.threads = 6;
  process.memory = 50_300_000;
  const file = process.path(script);
  const folder = absolute(process.cwd, script.includes('/') ? script.slice(0, script.lastIndexOf('/')) : '.');
  /** All scripts next to this one. A changed file is another node. */
  const look = () => new Map(process.files.look(folder)?.type === 'directory' ? process.files.list(folder).flatMap(({ name, node }) => (/\.[cm]?js$/.test(name) ? [[name, node] as const] : [])) : []);
  const tree = process.files.mountAt(folder)?.tree ?? process.files.tree;
  for (;;) {
    const before = look();
    const changed = Promise.withResolvers<string>();
    const stop = tree.watch(() => {
      const after = look();
      const name = [...new Set([...before.keys(), ...after.keys()])].find((name) => before.get(name) !== after.get(name));
      if (name) changed.resolve(name);
    });
    const child = process.spawn(['/usr/local/bin/node', script]);
    try {
      const code = await process.wait(Promise.race([child.exit, changed.promise]));
      if (typeof code === 'number') await process.complain(`${code === 0 ? 'Completed' : 'Failed'} running '${script}'. Waiting for file changes before restarting...\n`);
      const name = await process.wait(changed.promise);
      child.signal(SIGNALS.TERM!);
      // Editors often write a file in several steps.
      await process.sleep(200);
      await process.print(`Change detected in '${file.replace(/[^/]*$/, name)}'\nRestarting '${script}'\n`);
    } finally {
      stop();
    }
  }
}
