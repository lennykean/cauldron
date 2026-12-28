// Agent marks track lines by their text without modifying the source files.

import type { Range } from './editor.ts';

export interface Mark {
  /** From 1. The agent uses it in its text, too, so it stays the same when others are gone. */
  number: number;
  /** Absolute, in the container. */
  path: string;
  /** From 0. */
  line: number;
  text: string;
  /** What was in the line. */
  code: string;
}

/** The marks that belong together. */
export interface Answer {
  id: number;
  /** The terminal of the agent. */
  session: string;
  /** What people call it: Claude Code. */
  agent: string;
  title: string;
  /** Milliseconds since 1970. */
  time: number;
  marks: Mark[];
}

/** A part of a file that was replaced. */
export interface Edit extends Range {
  text: string;
}

/** For the time after a reload. */
export interface MarksState {
  answers: Answer[];
  shown?: number;
}

/** Older ones go when there are more. */
const MOST_ANSWERS = 20;

export class Marks {
  /** The newest one first. */
  #answers: Answer[];
  #shown: number | undefined;
  #nextId: number;
  /** Where somebody is on the way through them. */
  #current: Mark | undefined;
  /** Marks whose line or file changed while their box was busy; dropped once sent or closed. */
  #stale = new Set<Mark>();
  readonly #onChange: () => void;

  constructor(onChange: () => void, { answers, shown }: MarksState = { answers: [] }) {
    this.#onChange = onChange;
    this.#answers = answers;
    this.#shown = shown;
    this.#nextId = Math.max(0, ...answers.map((one) => one.id)) + 1;
  }

  get answers(): readonly Answer[] {
    return this.#answers;
  }

  /** The only one whose numbers are in the code, so that no two lines have the same. */
  get shown(): Answer | undefined {
    return this.#answers.find(({ id }) => id === this.#shown);
  }

  get current(): Mark | undefined {
    return this.#current;
  }

  get state(): MarksState {
    return { answers: this.#answers, shown: this.#shown };
  }

  /** A session behind the one in the panel, or an answer arriving while the box is busy, waits in the list. */
  add(answer: Omit<Answer, 'id'>, inPanel?: string, keepShown = false): void {
    const id = this.#nextId++;
    const defer = keepShown || (inPanel !== undefined && inPanel !== answer.session);
    this.#answers.unshift({ ...answer, id });
    if (this.#answers.length > MOST_ANSWERS) {
      const protectLast = defer && this.#answers.at(-1) === this.shown;
      this.#answers.splice(protectLast ? -2 : -1, 1);
    }
    this.show(defer ? this.#shown : id);
  }

  show(id: number | undefined): void {
    const stale = id !== this.#shown && this.#current && this.#stale.has(this.#current) ? this.#current : undefined;
    if (id !== this.#shown) this.#current = undefined;
    this.#shown = id;
    if (stale) {
      this.#stale.delete(stale);
      this.keep((one) => one !== stale);
      return;
    }
    this.#onChange();
  }

  close(): void {
    const stale = this.#current && this.#stale.has(this.#current) ? this.#current : undefined;
    this.#current = undefined;
    if (stale) {
      this.#stale.delete(stale);
      this.keep((one) => one !== stale);
      return;
    }
    this.#onChange();
  }

  /** Drops the current mark if it went stale while somebody was typing in its box. */
  finishBusy(): void {
    const stale = this.#current && this.#stale.has(this.#current) ? this.#current : undefined;
    if (!stale) return;
    this.#stale.delete(stale);
    this.keep((one) => one !== stale);
  }

  /** Goes on to the next one, or back with -1, and after the last one to the first. */
  step(by: 1 | -1): Mark | undefined {
    const marks = (this.shown ?? this.#answers[0])?.marks ?? [];
    const at = this.#current ? marks.indexOf(this.#current) : by === 1 ? -1 : 0;
    return marks.at((at + by) % marks.length);
  }

  /** Somebody goes there. */
  goTo(answer: Answer, mark: Mark): void {
    const stale = this.#current && this.#current !== mark && this.#stale.has(this.#current) ? this.#current : undefined;
    this.#shown = answer.id;
    this.#current = mark;
    if (stale) {
      this.#stale.delete(stale);
      this.keep((one) => one !== stale);
      return;
    }
    this.#onChange();
  }

  /** Keeps only those for which this is true. */
  keep(isKept: (mark: Mark, answer: Answer) => boolean): void {
    const count = this.#count();
    for (const answer of this.#answers) {
      answer.marks = answer.marks.filter((mark) => {
        const kept = isKept(mark, answer);
        if (!kept) this.#stale.delete(mark);
        return kept;
      });
    }
    if (this.#count() === count) return;
    this.#answers = this.#answers.filter(({ marks }) => marks.length > 0);
    if (this.#current && !this.shown?.marks.includes(this.#current)) this.#current = undefined;
    this.#onChange();
  }

  #count(): number {
    return this.#answers.reduce((sum, { marks }) => sum + marks.length, 0);
  }

  /** Somebody has changed a file. The places in `edits` are from before, and `lines` is what it has now. */
  follow(path: string, edits: readonly Edit[], lines: readonly string[], keepCurrent = false): void {
    let hasMoved = false;
    const gone = new Set<Mark>();
    for (const mark of this.#in(path)) {
      let { line } = mark;
      let isReplaced = false;
      for (const { start, end, text } of edits) {
        const isBefore = end.line < mark.line || (end.line === mark.line && end.character === 0);
        if (isBefore) line += text.split('\n').length - 1 - (end.line - start.line);
        // A formatter or an agent can write a whole file again.
        else if (start.line < mark.line && end.line >= mark.line) isReplaced = true;
      }
      const now = isReplaced ? nearest(lines, mark) : lines[line] === mark.code ? line : undefined;
      if (now === undefined) {
        if (keepCurrent && mark === this.#current) {
          this.#stale.add(mark);
          const next = Math.max(0, Math.min(isReplaced ? mark.line : line, Math.max(0, lines.length - 1)));
          if (next !== mark.line) [mark.line, hasMoved] = [next, true];
        } else {
          gone.add(mark);
        }
      } else {
        this.#stale.delete(mark);
        if (now !== mark.line) [mark.line, hasMoved] = [now, true];
      }
    }
    if (gone.size) this.keep((mark) => !gone.has(mark));
    else if (hasMoved) this.#onChange();
  }

  /** The same for a file that nobody has watched. */
  look(path: string, lines: readonly string[], keepCurrent = false): void {
    const everything = { start: { line: -1, character: 0 }, end: { line: Infinity, character: 0 }, text: '' };
    this.follow(path, [everything], lines, keepCurrent);
  }

  /** A file was deleted. Drops its marks, or holds the current mark until its busy box is sent or closed. */
  removeFile(path: string, keepCurrent = false): void {
    const gone = new Set<Mark>();
    for (const mark of this.#in(path)) {
      if (keepCurrent && mark === this.#current) this.#stale.add(mark);
      else gone.add(mark);
    }
    if (gone.size) this.keep((mark) => !gone.has(mark));
  }

  #in(path: string): Mark[] {
    return this.#answers.flatMap(({ marks }) => marks).filter((mark) => mark.path === path);
  }
}

/** The line with the same code that is not far away. */
function nearest(lines: readonly string[], { code, line }: Mark): number | undefined {
  const same = lines.flatMap((text, i) => (text === code ? [i] : []));
  return same.sort((a, b) => Math.abs(a - line) - Math.abs(b - line))[0];
}
