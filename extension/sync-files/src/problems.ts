/** Something is wrong with a file. `code` is the name of the error in Linux. */
export class FileProblem extends Error {
  override name = 'FileProblem';
  readonly code: string;
  readonly path: string;

  constructor(code: string, path: string, message = `${code}: ${texts[code] ?? 'unknown error'}, '${path}'`) {
    super(message);
    this.code = code;
    this.path = path;
  }
}

const texts: Record<string, string> = {
  EACCES: 'permission denied',
  EIO: 'input/output error',
  EISDIR: 'illegal operation on a directory',
  ELOOP: 'too many symbolic links encountered',
  ENOENT: 'no such file or directory',
  ENOTDIR: 'not a directory',
};
