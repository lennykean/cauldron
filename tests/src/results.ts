import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { resultsFolder, tree } from './paths.ts';
import type { Outcome, Result } from './types.ts';

export interface Run {
  /** ISO 8601. */
  when: string;
  target: string;
  /** The last commit, with a `+` if there were other changes. */
  commit: string;
  branch: string;
  arguments: string[];
  ms: number;
  results: Result[];
}

const git = (...args: string[]): string => execFileSync('git', args, { cwd: tree, encoding: 'utf8' }).trim();

/**
 * A run that is going on. Its file is there from the beginning and grows, because whoever stops a long
 * run wants to know what it has found until then.
 */
export class Recorder {
  readonly path: string;
  private readonly run: Run;
  private readonly order: string[];
  private readonly start = performance.now();
  private saved = 0;

  /** @param order The names of all cases. Results come in any order, but the file has this one. */
  constructor(target: string, args: string[], order: string[]) {
    this.order = order;
    const when = new Date().toISOString();
    const branch = git('branch', '--show-current');
    // Now and not at the end: somebody can move the tree to newer sources while the tests still run.
    const commit = git('rev-parse', '--short', 'HEAD') + (git('status', '--porcelain') ? '+' : '');
    this.run = { when, target, commit, branch, arguments: args, ms: 0, results: [] };
    const name = `${when.slice(0, 19).replaceAll(':', '')}-${branch.replace(/^live-/, '')}-${target}-${process.pid}.json`;
    this.path = join(resultsFolder, name);
  }

  get results(): Result[] {
    return this.run.results;
  }

  add(result: Result): void {
    this.results.push(result);
    if (performance.now() - this.saved > 10_000) this.save();
  }

  save(): void {
    this.saved = performance.now();
    this.run.ms = Math.round(this.saved - this.start);
    const place = new Map(this.order.map((id, index) => [id, index]));
    this.results.sort((a, b) => place.get(a.id)! - place.get(b.id)!);
    // Somebody may read it at this moment.
    writeFileSync(`${this.path}.new`, `${JSON.stringify(this.run, null, 1)}\n`);
    renameSync(`${this.path}.new`, this.path);
  }
}

/** Finds a run by its path, a part of its name, or `last` and `last-1` for the newest ones. */
export function loadRun(which: string): Run & { path: string } {
  if (existsSync(which)) return { path: which, ...(JSON.parse(readFileSync(which, 'utf8')) as Run) };
  const names = allRuns();
  const fromEnd = /^last(?:-(\d+))?$/.exec(which);
  const name = fromEnd ? names.at(-1 - Number(fromEnd[1] ?? 0)) : names.findLast((name) => name.includes(which));
  if (!name) throw new Error(`There is no run "${which}" in ${resultsFolder}`);
  const path = join(resultsFolder, name);
  return { path, ...(JSON.parse(readFileSync(path, 'utf8')) as Run) };
}

/** The names of all runs, oldest first. */
export const allRuns = (): string[] => readdirSync(resultsFolder).filter((name) => name.endsWith('.json')).sort();

/** Why a program was stopped. */
export const whyStopped = ({ hangs }: Outcome, limitSeconds: number): string =>
  hangs ? 'It hangs: no program does anything any more.' : `It did not end in ${limitSeconds} seconds.`;

/** What is known about a failure: `details`, and what our machine said to developers. */
export function withLog(details: string | undefined, { log }: Outcome): string | undefined {
  const lines = (log ?? '').split('\n').filter((line) => line.trim()).map((line) => `[machine] ${line}`);
  return [details, ...lines].filter(Boolean).join('\n') || undefined;
}

type Single = Pick<Result, 'verdict' | 'details'>;

/** The verdict of each single test, by its full name. */
export function flatten(results: Result[]): Map<string, Single> {
  const all = new Map<string, Single>();
  // Separately selected parts can report the same program ID in either order.
  const add = (name: string, result: Single) => {
    if (result.verdict !== 'skipped' || !all.has(name)) all.set(name, result);
  };
  for (const { id, verdict, details, parts } of results) {
    if (!parts?.length) add(id, { verdict, details });
    for (const part of parts ?? []) add(`${id}/${part.name}`, part);
  }
  return all;
}

export function count(results: Result[]): string {
  const counts = new Map<string, number>();
  for (const { verdict } of flatten(results).values()) counts.set(verdict, (counts.get(verdict) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1]).map(([verdict, number]) => `${number} ${verdict}`).join(', ');
}

/** What changed between two runs, for the tests that are in both. */
export function compareRuns(before: Run & { path: string }, after: Run & { path: string }): { text: string; broke: number } {
  const [a, b] = [flatten(before.results), flatten(after.results)];
  // A program can break before reporting any parts. Count that failure once under the program's name.
  const hadPassingParts = new Set<string>();
  for (const { id, parts } of before.results) {
    if (parts?.some((part) => part.verdict === 'pass')) hadPassingParts.add(id);
  }
  const broke: string[] = [];
  const fixed: string[] = [];
  let same = 0;
  for (const [name, { verdict, details }] of b) {
    const previous = a.get(name)?.verdict ?? 'skipped';
    const old = previous === 'skipped' && hadPassingParts.has(name) ? 'pass' : previous;
    if (old === 'skipped' || verdict === 'skipped') continue;
    if (old === verdict || (old !== 'pass' && verdict !== 'pass')) same++;
    else if (verdict === 'pass') fixed.push(`  ${name}`);
    else broke.push(`  ${name}: ${verdict}\n${indent(details ?? '', 6)}`);
  }
  const slower: string[] = [];
  const old = new Map(before.results.map((result) => [result.id, result]));
  for (const { id, ms, verdict } of after.results) {
    const was = old.get(id);
    if (!ms || !was?.ms || verdict !== 'pass' || was.verdict !== 'pass') continue;
    if (ms > was.ms * 1.5 && ms - was.ms > 500) slower.push(`  ${id}: ${was.ms} ms, now ${ms} ms`);
  }
  const lines = [
    `Before: ${basename(before.path)} (${before.commit}, ${before.target}, ${count(before.results)})`,
    `After:  ${basename(after.path)} (${after.commit}, ${after.target}, ${count(after.results)})`,
    broke.length ? `\nBroke (${broke.length}):\n${broke.join('\n')}` : '\nNothing broke.',
    fixed.length ? `\nFixed (${fixed.length}):\n${fixed.join('\n')}` : '',
    slower.length ? `\nMuch slower (${slower.length}):\n${slower.join('\n')}` : '',
    `\nNo change: ${same}`,
  ];
  return { text: lines.filter(Boolean).join('\n'), broke: broke.length };
}

export const indent = (text: string, spaces: number): string =>
  text.split('\n').map((line) => ' '.repeat(spaces) + line).join('\n');
