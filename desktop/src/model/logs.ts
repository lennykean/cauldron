// The output of containers as lines: read from the streams, kept, and filtered.

import type { ContainerDetails, DockerClient, OutputChunk } from '@cauldron/api-client';
import { exitWords } from './status.ts';
import { AnsiReader, type Span } from './ansi.ts';

export interface LogLine {
  /** Counts up. The first line of the container has 0. */
  number: number;
  /** In milliseconds since 1970, or undefined if the engine did not say. */
  time: number | undefined;
  stderr: boolean;
  text: string;
  spans: Span[] | undefined;
  /** Set for a line that is not from the program: the container started or ended here. */
  event?: 'start' | 'exit' | 'failure';
  /** Only if the list has lines of several containers. */
  source?: LogSource;
}

/** One of several containers. */
export interface LogSource {
  id: string;
  /** What stands in front of its lines. */
  name: string;
  /** Its place in the list of containers, from 0. */
  index: number;
}

type NewLine = Omit<LogLine, 'number'>;

/** Enough to search through, and little enough for the memory of a page. */
const MOST = 100_000;
/** Not one by one, because that would move everything each time. */
const DROP = 10_000;
/** Progress bars can write megabytes into one line. */
const LONGEST_REST = 100_000;

const TIME = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)/;
/** In front of a line. */
const STAMP = new RegExp(`${TIME.source} `);

/** In milliseconds, with parts of one, so that lines right after each other have different times. */
function timeOf(text: string): number | undefined {
  const [match, seconds, parts, zone] = TIME.exec(text) ?? [];
  return match === undefined ? undefined : Date.parse(seconds! + zone!) + Number(parts ?? 0) * 1000;
}

/** Puts the chunks of one stream together to lines. If they have times, every line begins with one. */
class LineReader {
  readonly #decoder = new TextDecoder();
  readonly #ansi = new AnsiReader();
  readonly #stderr: boolean;
  readonly #hasTimes: boolean;
  #rest = '';

  constructor(stderr: boolean, hasTimes = true) {
    this.#stderr = stderr;
    this.#hasTimes = hasTimes;
  }

  read(data: Uint8Array): NewLine[] {
    const [end, ...more] = this.#decoder.decode(data, { stream: true }).split('\n');
    const lines = [this.#rest + end, ...more];
    this.#rest = shorten(lines.pop()!);
    return lines.map((line) => this.#line(line));
  }

  /** The line that nothing has ended yet, for example the prompt of a shell. */
  get unfinished(): NewLine | undefined {
    const line = this.#rest ? this.#line(this.#rest, (text) => this.#ansi.peek(text)) : undefined;
    return line?.text ? line : undefined;
  }

  /** The last line, if nothing ended it. */
  end(): NewLine[] {
    const rest = this.#rest + this.#decoder.decode();
    this.#rest = '';
    return rest ? [this.#line(rest)] : [];
  }

  #line(line: string, read = (text: string) => this.#ansi.read(text)): NewLine {
    const [stamp = ''] = (this.#hasTimes && STAMP.exec(line)) || [];
    return { time: timeOf(stamp), stderr: this.#stderr, ...read(line.slice(stamp.length)) };
  }
}

/** Keeps the time, and what came after the last way back to the beginning of the line. */
function shorten(rest: string): string {
  if (rest.length < LONGEST_REST) return rest;
  const [time = ''] = STAMP.exec(rest) ?? [];
  return time + rest.slice(Math.max(time.length, rest.lastIndexOf('\r', rest.length - 2) + 1)).slice(0, LONGEST_REST);
}

/** Lines that somebody can look at while more of them come. */
export abstract class LineList {
  /** The oldest first. Only this class changes it. */
  readonly lines: LogLine[] = [];
  /** Changes with every new line. */
  version = 0;
  /** The number of the next line. */
  protected next = 0;
  readonly #listeners = new Set<() => void>();
  #announced = false;

  /** What programs have written since their last lines ended. It can still change. */
  abstract get unfinished(): LogLine[];

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** How many lines are gone, because there were too many. */
  get dropped(): number {
    return this.next - this.lines.length;
  }

  protected push(line: NewLine): void {
    this.lines.push({ ...line, number: this.next++ });
  }

  /** Drops what is too much, and tells everybody. */
  protected changed(): void {
    if (this.lines.length > MOST) this.lines.splice(0, this.lines.length - MOST + DROP);
    this.version++;
    if (this.#announced) return;
    // A program can write thousands of lines between two frames. One notice is enough for them.
    this.#announced = true;
    const tell = () => {
      this.#announced = false;
      for (const listener of this.#listeners) listener();
    };
    if (typeof requestAnimationFrame === 'function' && !document.hidden) requestAnimationFrame(tell);
    else setTimeout(tell, 50);
  }
}

/** All lines of one container. They stay when it restarts. */
export class LogLines extends LineList {
  #streams = this.#newStreams();
  /** Events that no line has passed yet, the first one first. */
  #events: NewLine[] = [];
  /** All events that were ever here. */
  readonly #marked = new Set<string>();
  /** Between two streams. */
  #isOver = false;
  #newest = -Infinity;
  /** The same without events. */
  #written = -Infinity;
  /** Everything until this time came with an earlier stream. */
  #known = -Infinity;

  get unfinished(): LogLine[] {
    const open = [this.#streams.stdout.unfinished, this.#streams.stderr.unfinished].filter((line) => line !== undefined);
    return open.filter(({ time }) => time === undefined || time > this.#known).map((line, i) => ({ ...line, number: this.next + i }));
  }

  /** Hands all lines over to another list. */
  take(): LogLine[] {
    return this.lines.splice(0);
  }

  /** When the last line was written, for asking what came after it. */
  get newest(): number | undefined {
    return Number.isFinite(this.#newest) ? this.#newest : undefined;
  }

  /** The container has started or ended. The line for it goes in front of the first one that is newer. */
  mark(event: NonNullable<LogLine['event']>, time: number, text: string): void {
    const name = `${event} ${time}`;
    // A program can write within the millisecond in which its container starts, and that is not before the start.
    const isLate = time < this.#newest || (event === 'start' && time === this.#written);
    if (isLate || this.#marked.has(name)) return;
    this.#marked.add(name);
    const line = { event, time, text, stderr: false, spans: undefined };
    if (this.#isOver) return this.#append([line]);
    this.#events.push(line);
    this.#events.sort((a, b) => a.time! - b.time!);
  }

  add({ stream, data }: OutputChunk): void {
    this.#isOver = false;
    this.#append(this.#streams[stream === 'stderr' ? 'stderr' : 'stdout'].read(data));
    this.changed();
  }

  /** The stream is over. The next one starts anew, and may repeat what is already here. */
  end({ complete = true } = {}): void {
    if (complete) this.#append([...this.#streams.stdout.end(), ...this.#streams.stderr.end()]);
    this.#isOver = true;
    this.#append(this.#events);
    this.#events = [];
    this.#streams = this.#newStreams();
    this.#known = this.#newest;
  }

  #newStreams() {
    return { stdout: new LineReader(false), stderr: new LineReader(true) };
  }

  #append(lines: NewLine[]): void {
    if (!lines.length) return;
    for (const line of lines) {
      if (!line.event && line.time !== undefined && line.time <= this.#known) continue;
      // It is no news that a container has started once.
      if (line.event === 'start' && this.next === 0) continue;
      const { time = this.#newest } = line;
      while (this.#events.length && line !== this.#events[0] && this.#events[0]!.time! <= time) {
        const event = this.#events.shift()!;
        if (event.event !== 'start' || this.next > 0) this.push(event);
      }
      this.push(line);
      this.#newest = Math.max(this.#newest, time);
      if (!line.event) this.#written = this.#newest;
    }
    this.changed();
  }
}

/** What programs write while something is made: one step after the other, each with a heading. */
export class StepLines extends LineList {
  readonly #readers = new Map<string, LineReader>();
  /** The step that has written last. */
  #latest = '';

  get unfinished(): LogLine[] {
    const line = this.#readers.get(this.#latest)?.unfinished;
    return line ? [{ ...line, number: this.next }] : [];
  }

  heading(text: string, time: number): void {
    this.push({ time, stderr: false, text, spans: [{ at: 0, style: { bold: true } }] });
    this.changed();
  }

  line(text: string, time: number, stderr: boolean): void {
    this.push({ stderr, ...new AnsiReader().read(text), time });
    this.changed();
  }

  /** A piece of what a step has written. It can end in the middle of a line. */
  output(step: string, data: Uint8Array, time: number, stderr: boolean): void {
    let reader = this.#readers.get(step);
    if (!reader) this.#readers.set(step, (reader = new LineReader(stderr, false)));
    this.#latest = step;
    for (const line of reader.read(data)) this.push({ ...line, stderr, time });
    this.changed();
  }

  end(step: string, time: number): void {
    for (const line of this.#readers.get(step)?.end() ?? []) this.push({ ...line, time });
    this.#readers.delete(step);
    this.changed();
  }
}

/**
 * Reads what a container writes, until it ends, or without `follow` what it has written until now.
 * Another call goes on where this one ended.
 */
export async function followLogs(docker: DockerClient, id: string, logs: LogLines, tail: number | undefined, signal: AbortSignal, follow = true): Promise<void> {
  const since = logs.newest;
  try {
    const stream = await docker.containers.logs(id, { follow, timestamps: true, ...(since === undefined ? { tail } : { since: since / 1000 }), signal });
    for await (const chunk of stream) logs.add(chunk);
  } finally {
    logs.end({ complete: !signal.aborted });
  }
}

/** Adds when the container has started and ended the last time. */
export function markStates(logs: LogLines, { State }: Pick<ContainerDetails, 'State'>): void {
  const [started = 0, finished = 0] = [timeOf(State.StartedAt), timeOf(State.FinishedAt)];
  if (started > 0) logs.mark('start', started, 'Started');
  if (!State.Running && finished > 0) logs.mark(State.ExitCode === 0 || State.ExitCode === 143 ? 'exit' : 'failure', finished, exitWords(State));
}

export interface Search {
  text: string;
  regex: boolean;
  matchCase: boolean;
}

/** Undefined without anything to search for. Throws if the regular expression is wrong. */
export function pattern({ text, regex, matchCase }: Search): RegExp | undefined {
  if (!text) return undefined;
  return new RegExp(regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), matchCase ? 'gu' : 'giu');
}

export type StreamChoice = 'all' | 'stdout' | 'stderr';

/**
 * Where each line is when they are below each other. Lines can need more than one row, and a filter
 * leaves out some of them.
 */
export class LogRows {
  /** The lines that are shown. */
  readonly shown: LogLine[] = [];
  /** For each of them, how many rows are above it. */
  readonly #tops: number[] = [];
  /** All rows together. */
  rows = 0;
  /** The longest line, in characters. */
  widest = 0;
  /** How many rows are gone at the top since the beginning. */
  gone = 0;
  readonly #source: Pick<LineList, 'lines' | 'unfinished'>;
  readonly #filter: RegExp | undefined;
  readonly #stream: StreamChoice;
  readonly #only: ReadonlySet<string>;
  /** How many characters fit in a row, or infinite if lines do not wrap. */
  readonly columns: number;
  #next: number;
  /** How many of them, at the end, are not finished. */
  #open = 0;

  /** `only` are the IDs of the containers to show, or nothing for all. `after` leaves out everything until this line. */
  constructor(
    source: Pick<LineList, 'lines' | 'unfinished'>,
    { filter, stream = 'all', only = new Set(), columns = Infinity, after = -1 }: { filter?: RegExp; stream?: StreamChoice; only?: ReadonlySet<string>; columns?: number; after?: number } = {},
  ) {
    this.#source = source;
    this.#filter = filter;
    this.#stream = stream;
    this.#only = only;
    this.columns = columns;
    this.#next = after + 1;
    this.update();
  }

  /** Takes in what is new. */
  update(): void {
    const { lines } = this.#source;
    for (; this.#open > 0; this.#open--) {
      this.shown.pop();
      this.rows = this.#tops.pop()!;
    }
    const first = lines[0]?.number ?? 0;
    if (this.shown.length && this.shown[0]!.number < first) {
      const keep = this.shown.findIndex(({ number }) => number >= first);
      const count = keep < 0 ? this.shown.length : keep;
      const gone = keep < 0 ? this.rows : this.#tops[keep]!;
      this.shown.splice(0, count);
      this.#tops.splice(0, count);
      for (let i = 0; i < this.#tops.length; i++) this.#tops[i]! -= gone;
      this.rows -= gone;
      this.gone += gone;
    }
    for (let i = Math.max(0, this.#next - first); i < lines.length; i++) this.#consider(lines[i]!);
    this.#next = Math.max(this.#next, (lines.at(-1)?.number ?? -1) + 1);
    const finished = this.shown.length;
    for (const line of this.#source.unfinished) this.#consider(line);
    this.#open = this.shown.length - finished;
  }

  #consider(line: LogLine): void {
    if (this.#only.size > 0 && line.source && !this.#only.has(line.source.id)) return;
    if (line.event && (this.#filter || this.#stream !== 'all')) return;
    if (this.#stream !== 'all' && line.stderr !== (this.#stream === 'stderr')) return;
    if (this.#filter) {
      this.#filter.lastIndex = 0;
      if (!this.#filter.test(line.text)) return;
    }
    const width = widthOf(line.text);
    this.shown.push(line);
    this.#tops.push(this.rows);
    this.rows += Math.max(1, Math.ceil(width / this.columns));
    this.widest = Math.max(this.widest, width);
  }

  topOf(index: number): number {
    return this.#tops[index] ?? this.rows;
  }

  /** The line in this row. */
  at(row: number): number {
    let [low, high] = [0, this.#tops.length - 1];
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (this.#tops[middle]! <= row) low = middle;
      else high = middle - 1;
    }
    return Math.max(0, low);
  }

  /** Where the line with this number is, or the next one after it. */
  find(number: number): number {
    const index = this.shown.findIndex((line) => line.number >= number);
    return index < 0 ? this.shown.length - 1 : index;
  }
}

// eslint-disable-next-line no-control-regex
const NARROW = /^[\x20-\x7e]*$/;
/** East Asian letters and emoji take two columns in fonts where all letters are equally wide. */
const WIDE = /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;

/** In columns. */
export function widthOf(text: string): number {
  if (NARROW.test(text)) return text.length;
  let width = 0;
  for (const letter of text) width += WIDE.test(letter) ? 2 : 1;
  return width;
}
