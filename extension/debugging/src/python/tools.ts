// Brings debugpy into a container. It comes with the page, so this works in every container that has Python, and nothing
// is downloaded from anywhere else.

import { checksum } from '../checksum.ts';
import type { Environment } from '../../../container-tools/api.ts';

/** Beside the folder first, so that nobody finds half of it. Another window can be faster. */
const UNPACK = `import os, shutil, sys, tarfile
folder = sys.argv[1]
new = "%s.%d" % (folder, os.getpid())
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|gz") as archive:
    archive.extractall(new)
try:
    os.rename(new, folder)
except OSError:
    shutil.rmtree(new)
`;

export class PythonTools {
  readonly #load: () => Promise<Uint8Array>;
  #archive: Promise<Uint8Array> | undefined;

  /** `load` returns what debugger/build.ts has packed. */
  constructor(load: () => Promise<Uint8Array>) {
    this.#load = load;
  }

  /** The folder with sitecustomize.py, attach.py and debugpy. `python` is a text for `sh`, which can use `$1`. */
  async in(environment: Environment, python: string, argument = ''): Promise<string> {
    this.#archive ??= this.#load();
    const archive = await this.#archive.catch((error) => {
      this.#archive = undefined;
      throw error;
    });
    // Another version of Cauldron has another folder. Python can write there what it has compiled, for the next time.
    const folder = `/tmp/cauldron-debugpy-${checksum(archive)}`;
    const program = environment.spawn('sh', ['-c', `[ -d ${folder} ] && exit; exec ${python} -I -W ignore -c "$2" ${folder}`, 'sh', argument, UNPACK], { cwd: '/' });
    const writer = program.stdin.getWriter();
    // If the folder is there, nobody reads.
    writer.write(archive).then(() => writer.close()).catch(() => {});
    const [{ code }, text] = await Promise.all([program.ended, new Response(program.stderr).text(), program.stdout.cancel()]);
    if (code) throw new Error(`The debugger could not be brought into ${environment.name}: ${text.trim().split('\n').at(-1) || `it ended with ${code}`}`);
    return folder;
  }
}
