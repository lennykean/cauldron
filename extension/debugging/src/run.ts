import type { Environment } from '../../container-tools/api.ts';

/** What a script for `sh` prints. Rejects if it fails. */
export async function output(environment: Environment, script: string, args: readonly string[] = [], cwd = '/', input?: Uint8Array): Promise<string> {
  const { stdin, stdout, stderr, ended } = environment.spawn('sh', ['-c', script, 'sh', ...args], { cwd });
  const writer = stdin.getWriter();
  // Nobody has to read it.
  (input ? writer.write(input) : Promise.resolve()).then(() => writer.close()).catch(() => {});
  const [text, problem, { code }] = await Promise.all([new Response(stdout).text(), new Response(stderr).text(), ended]);
  if (code) throw new Error(problem.trim().split('\n').at(-1) || `It ended with ${code}`);
  return text;
}
