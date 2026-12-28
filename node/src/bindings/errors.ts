// `internalBinding('errors')`: what happens to errors that nobody catches. node_errors.cc.

import { description, environment, Exit, privateSymbols } from '../environment.ts';
import * as files from '../files.ts';
import { framesOf, setPrepare, sourceOf } from '../stacks.ts';
import { exit, sayAtLast } from '../system.ts';
import { decodeUtf8 } from '../text.ts';

const { exitCodes } = description;
const arrowSymbol = privateSymbols.arrow_message_private_symbol!;
const decoratedSymbol = privateSymbols.decorated_private_symbol!;

type Enhance = (error: unknown) => unknown;
let beforeInspector: Enhance = () => {};
let afterInspector: Enhance = () => {};
let mapSourceLine: ((file: string, line: number, column: number) => string | undefined) | undefined;
let hasSourceMaps = false;
/** Set by `lib/`: finds source maps in code that was evaluated. */
export let cacheGeneratedSourceMap: ((content: string) => void) | undefined;

/** Where in a program something is, with the line of its source. */
export interface Place {
  file: string;
  line: number;
  /** Counts from zero. */
  column: number;
  /** How many characters it is about. */
  length: number;
  text: string;
}

/** The lines of a file or of evaluated code. */
function sourceLines(file: string): string[] | undefined {
  let source = sourceOf(file);
  if (source === undefined) {
    const path = file.startsWith('file://') ? decodeURIComponent(file.slice(7)) : file;
    if (!path.startsWith('/')) return undefined;
    const content = files.readFile(path);
    if (typeof content === 'number') return undefined;
    source = decodeUtf8(content, 0, content.length);
  }
  return source.split(/\r?\n/);
}

/**
 * Where an error was thrown. The engine only tells where it was made, so if that was in or just before a `throw`,
 * this looks for it.
 */
export function placeOf(error: unknown, isThrown = true): Place | undefined {
  const frame = framesOf(error)?.find((frame) => frame.getScriptNameOrSourceURL());
  if (!frame) return undefined;
  const file = frame.getScriptNameOrSourceURL()!;
  let line = frame.getLineNumber() ?? 1;
  let column = Math.max((frame.getColumnNumber() ?? 1) - 1, 0);
  const lines = sourceLines(file);
  if (!lines) return undefined;
  if (isThrown) {
    const before = lines[line - 1]?.slice(0, column) ?? '';
    const name = /(?:^|[\s{;(])(?:(?:const|let|var)\s+)?([\w$]+)\s*=\s*(?:new\s*)?$/.exec(before)?.[1];
    const thrown = /(?:^|[^\w$.])throw\s+(?:new\s+)?$/.exec(before);
    if (thrown) {
      column = before.lastIndexOf('throw');
    } else if (name) {
      const pattern = new RegExp(`(^|[^\\w$.])throw\\s+${name.replaceAll('$', '\\$')}\\b`);
      for (let index = line - 1; index < Math.min(line + 40, lines.length); index++) {
        const match = pattern.exec(lines[index]!);
        if (!match) continue;
        line = index + 1;
        column = match.index + match[1]!.length;
        break;
      }
    }
  }
  return { file, line, column, length: 1, text: lines[line - 1] ?? '' };
}

/** The line of the source with a mark below, as `GetErrorSource` writes it. */
export function arrowFor({ file, line, column, length, text }: Place): string {
  if (hasSourceMaps && mapSourceLine) {
    const mapped = mapSourceLine(file, line, column);
    if (typeof mapped === 'string') return mapped;
  }
  if (text.includes('node-do-not-add-exception-line')) return '';
  let mark = '';
  for (const letter of text.slice(0, column)) mark += letter === '\t' ? '\t' : ' ';
  return `${file}:${line}\n${text}\n${mark}${'^'.repeat(Math.max(length, 1))}\n`;
}

/** Remembers the line that belongs to an error. */
export function appendLine(error: unknown, place: Place | undefined): void {
  if (!place || typeof error !== 'object' || error === null) return;
  const holder = error as Record<symbol, unknown>;
  if (typeof holder[arrowSymbol] === 'string') return;
  const arrow = arrowFor(place);
  if (arrow) holder[arrowSymbol] = arrow;
}

/** Puts the line in front of the stack trace, for errors of code that was compiled or evaluated. */
export function decorate(error: unknown, place: Place | undefined): void {
  if (typeof error !== 'object' || error === null) return;
  const holder = error as Record<PropertyKey, unknown>;
  if (holder[decoratedSymbol]) return;
  appendLine(error, place);
  try {
    const { stack } = holder;
    if (typeof holder[arrowSymbol] !== 'string' || typeof stack !== 'string') return;
    holder.stack = `${holder[arrowSymbol]}\n${stack}`;
    holder[decoratedSymbol] = true;
  } catch {
    // Whatever a getter of the program throws does not matter here.
  }
}

function attempt<T>(act: () => T): T | undefined {
  try {
    return act();
  } catch {
    return undefined;
  }
}

/** Text for any value, without running code of the program if possible. */
function plainText(value: unknown): string {
  if (typeof value === 'symbol') return value.toString();
  if (typeof value === 'object' && value !== null) {
    return attempt(() => String(value)) ?? Object.prototype.toString.call(value);
  }
  return String(value);
}

const isNativeError = (value: unknown): value is Error => attempt(() => value instanceof Error) ?? false;

/** `PrintException` and `ReportFatalException`. */
function report(error: unknown, place: Place | undefined, isEnhanced: boolean): void {
  const holder = error as Record<PropertyKey, unknown> | undefined;
  const isObject = typeof error === 'object' && error !== null;
  const isDecorated = isObject && holder![decoratedSymbol] === true;
  if (isObject && !isDecorated) appendLine(error, place);
  let trace: unknown;
  if (isObject && isNativeError(error)) {
    if (isEnhanced) {
      attempt(() => beforeInspector(error));
      trace = attempt(() => afterInspector(error));
    }
    if (typeof trace !== 'string') trace = attempt(() => holder!.stack);
  }
  const arrow = isObject && !isDecorated ? holder![arrowSymbol] : undefined;
  let text = '';
  if (typeof trace === 'string' && trace) {
    text = typeof arrow === 'string' ? `${arrow}\n${trace}\n` : `${trace}\n`;
  } else {
    const shown = attempt(() => (isObject && typeof holder!.message === 'string' && typeof holder!.name === 'string'
      ? `${holder!.name}: ${holder!.message}` : undefined));
    const line = typeof arrow === 'string' ? arrow : place ? arrowFor(place) : '';
    text = shown !== undefined ? `${line ? `${line}\n` : ''}${shown}\n`
      : `${line || 'Uncaught:'}\n${isObject ? attempt(() => inspect(error)) ?? plainText(error) : inspect(error)}\n`;
    text += '(Use `node --trace-uncaught ...` to show where the exception was thrown)\n';
  }
  sayAtLast(`${text}\nNode.js ${description.version}\n`);
}

const inspect = (value: unknown): string =>
  attempt(() => environment.requireBuiltin('internal/util/inspect').inspect(value) as string) ?? plainText(value);

/** An error that nobody has caught. Returns only if the program deals with it. */
export function triggerUncaughtException(error: unknown, isFromPromise = false): void {
  const fatal = environment.process._fatalException;
  const place = attempt(() => placeOf(error, !isFromPromise));
  if (typeof fatal !== 'function') {
    // Node itself has not started yet.
    report(error, place, false);
    exit(exitCodes.kExceptionInFatalExceptionHandler - 1);
  }
  let isHandled: unknown;
  try {
    isHandled = fatal.call(environment.process, error, isFromPromise);
  } catch (thrown) {
    report(thrown, attempt(() => placeOf(thrown)), true);
    exit(exitCodes.kExceptionInFatalExceptionHandler);
  }
  if (isHandled !== false) return;
  report(error, place, true);
  const code = environment.exit[Exit.HasCode] ? environment.exit[Exit.Code]! : 0;
  exit(code || exitCodes.kGenericUserError);
}

export const makeErrors = () => ({
  setPrepareStackTraceCallback: setPrepare,
  setGetSourceMapErrorSource(callback: typeof mapSourceLine) {
    mapSourceLine = callback;
  },
  setSourceMapsEnabled(isOn: boolean) {
    hasSourceMaps = isOn;
  },
  setMaybeCacheGeneratedSourceMap(callback: (content: string) => void) {
    cacheGeneratedSourceMap = callback;
  },
  setEnhanceStackForFatalException(before: Enhance, after: Enhance) {
    beforeInspector = before;
    afterInspector = after;
  },
  noSideEffectsToString: plainText,
  triggerUncaughtException,
  getErrorSourcePositions(error: unknown) {
    const place = placeOf(error, false);
    return {
      sourceLine: place?.text ?? '',
      scriptResourceName: place?.file ?? '',
      lineNumber: place?.line ?? 0,
      startColumn: place?.column ?? 0,
    };
  },
  exitCodes,
});
