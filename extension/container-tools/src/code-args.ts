// Pure argument parsing and POSIX path normalization for `code FILE`, kept free of `vscode` imports so unit tests run directly in Node.

export interface Target {
  path: string;
  /** 1-based, when specified via `--goto` or `file:line[:col]`. */
  line?: number;
  column?: number;
}

export type ParsedCode =
  | { kind: 'help' }
  | { kind: 'error'; message: string }
  | { kind: 'stdin'; wait: boolean }
  | { kind: 'diff'; left: string; right: string; wait: boolean }
  | { kind: 'open'; targets: Target[]; goto: boolean; wait: boolean };

/** Normalizes a POSIX path relative to `folder` without Node's `path` module (this runs in VS Code's web extension host). */
export function resolvePath(folder: string, raw: string): string {
  const joined = raw.startsWith('/') ? raw : `${folder || '/'}/${raw}`;
  const parts: string[] = [];
  for (const part of joined.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

/** Splits `file:12:4` or `file:12` when a positive line number is present. */
export function splitLocation(raw: string): { path: string; line?: number; column?: number } {
  const match = /^(.*):(\d+):(\d+)$/.exec(raw) ?? /^(.*):(\d+)$/.exec(raw);
  if (!match || !match[1]) return { path: raw };
  const line = Number(match[2]);
  const column = match[3] ? Number(match[3]) : undefined;
  if (line < 1 || (column !== undefined && column < 1)) return { path: raw };
  return { path: match[1], line, ...(column !== undefined && { column }) };
}

export function parseCodeArgs(args: readonly string[], folder: string): ParsedCode {
  let goto = false;
  let diff = false;
  let wait = false;
  let stdin = false;
  let endOfOptions = false;
  const rawTargets: string[] = [];

  for (const arg of args) {
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && arg === '-') {
      stdin = true;
      continue;
    }
    if (!endOfOptions && arg.startsWith('-') && arg.length > 1) {
      if (arg === '-h' || arg === '--help') return { kind: 'help' };
      if (arg === '-g' || arg === '--goto') {
        goto = true;
        continue;
      }
      if (arg === '-d' || arg === '--diff') {
        diff = true;
        continue;
      }
      if (arg === '-w' || arg === '--wait') {
        wait = true;
        continue;
      }
      if (arg === '-r' || arg === '--reuse-window' || arg === '-n' || arg === '--new-window') continue;
      return { kind: 'error', message: `code: unknown option '${arg}'` };
    }
    rawTargets.push(arg);
  }

  if (stdin) {
    if (diff || rawTargets.length > 0) return { kind: 'error', message: 'code: cannot combine - with file paths' };
    return { kind: 'stdin', wait };
  }
  if (diff) {
    if (rawTargets.length !== 2) return { kind: 'error', message: 'code: --diff takes two files' };
    return { kind: 'diff', left: resolvePath(folder, rawTargets[0]!), right: resolvePath(folder, rawTargets[1]!), wait };
  }
  if (rawTargets.length === 0) return { kind: 'help' };
  const targets = rawTargets.map((raw) => {
    if (!goto) return { path: resolvePath(folder, raw) };
    const { path, line, column } = splitLocation(raw);
    return { path: resolvePath(folder, path), ...(line !== undefined && { line }), ...(column !== undefined && { column }) };
  });
  return { kind: 'open', targets, goto, wait };
}
