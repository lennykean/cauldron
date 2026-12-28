import { posix } from 'node:path';
import { foldersOf, type Project, type Start } from './starts.ts';

/** Where people put the app of FastAPI and Flask. */
const APP = ['main.py', 'app.py', 'app/main.py', 'app/__init__.py', 'src/main.py', 'src/app.py', 'api/main.py', 'server.py', 'asgi.py', 'wsgi.py'];

export async function pythonStarts(project: Project): Promise<Start[]> {
  const { root, files, open } = project;
  const program = open?.path.endsWith('.py') ? open.path : undefined;
  const starts: Start[] = [];

  for (const folder of await foldersOf(project, 'manage.py')) {
    starts.push(launch('app', 'python manage.py runserver', posix.relative(root, `${folder}/manage.py`), { program: `${folder}/manage.py`, args: ['runserver'], django: true, cwd: folder }));
  }
  const folder = (await foldersOf(project, 'pyproject.toml'))[0] ?? (await foldersOf(project, 'requirements.txt'))[0] ?? root;
  const places = [...new Set([...(program ? [posix.relative(folder, program)] : []), ...APP])].filter((path) => !path.startsWith('..'));
  const app = starts.length === 0 && (await Promise.all(places.map(async (path) => frameworkOf(path, await files.read(posix.join(folder, path)))))).find(Boolean);
  if (app) {
    const { framework, path, name } = app;
    const module = path.replace(/(\/__init__)?\.py$/, '').replaceAll('/', '.');
    const args = framework === 'fastapi' ? [`${module}:${name}`, '--reload'] : ['--app', `${module}:${name}`, 'run', '--debug', '--no-debugger'];
    const command = framework === 'fastapi' ? 'uvicorn' : 'flask';
    starts.push(launch('app', `${command} ${args.join(' ')}`, posix.join(posix.relative(root, folder), path), { module: command, args, jinja: true, cwd: folder }));
  }
  if (program) {
    const from = posix.relative(root, program);
    const isTest = /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(program);
    const usesPytest = isTest && !/^(import|from) unittest/m.test(open!.text);
    if (usesPytest) starts.push(launch('tests', `pytest ${posix.basename(program)}`, from, { module: 'pytest', args: [program], cwd: folder }));
    else starts.push(launch(isTest ? 'tests' : 'file', `python ${posix.basename(program)}`, from, { ...(isTest ? { module: 'unittest', args: [program] } : { program }), cwd: folder }));
  }
  return starts;
}

const launch = (kind: Start['kind'], label: string, from: string, more: object): Start => ({
  kind,
  label,
  from,
  config: { type: 'debugpy', request: 'launch', name: label, console: 'integratedTerminal', ...more },
});

function frameworkOf(path: string, text = ''): { framework: 'fastapi' | 'flask'; path: string; name: string } | undefined {
  const [, name, framework] = /^(\w+)(?:\s*:[^=\n]*)?\s*=\s*(FastAPI|Flask)\(/m.exec(text) ?? [];
  return name && framework ? { framework: framework.toLowerCase() as 'fastapi' | 'flask', path, name } : undefined;
}
