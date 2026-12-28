// Numbers and times as text, in the way that Docker writes them.

import type { FileType } from '@cauldron/api-client';

const DECIMAL = ['B', 'kB', 'MB', 'GB', 'TB'];

/** For what is on disk, for example `58.4 MB`. */
export const bytes = (value: number): string => scaled(value, 1000, DECIMAL);

/** `31 of 45 MB`: both in the unit of the whole, so that nothing jumps while the first number grows. */
export function amount(part: number, whole: number): string {
  let [unit, step] = [0, 1];
  while (whole >= step * 999.5 && unit < DECIMAL.length - 1) {
    unit++;
    step *= 1000;
  }
  const places = unit > 0 && whole < step * 9.95 ? 1 : 0;
  return `${(part / step).toFixed(places)} of ${(whole / step).toFixed(places)} ${DECIMAL[unit]}`;
}

/** For memory, for example `312 MB`, and at least `1 MB`. The number is the one of `docker stats`, which counts in steps of 1024. */
export const memory = (value: number): string => scaled(Math.max(value, 1024 ** 2), 1024, DECIMAL);

/** `1.1 of 4 GB`, for memory. Both are in the unit of the whole. */
export function memoryOf(used: number, total: number): { used: string; total: string } {
  const unit = Math.min(DECIMAL.length - 1, Math.max(0, Math.floor(Math.log2(Math.max(1, total)) / 10)));
  const size = 1024 ** unit;
  return { used: (used / size).toFixed(1), total: `${digits(total / size, false)} ${DECIMAL[unit]}` };
}

/** The same for what is on disk. */
export function spaceOf(used: number, total: number): { used: string; total: string } {
  const unit = Math.min(DECIMAL.length - 1, Math.max(0, Math.floor(Math.log10(Math.max(1, total)) / 3)));
  const size = 1000 ** unit;
  return { used: (used / size).toFixed(1), total: `${digits(total / size, false)} ${DECIMAL[unit]}` };
}

function scaled(value: number, step: number, units: string[]): string {
  let unit = 0;
  while (value >= step * 0.9995 && unit < units.length - 1) {
    value /= step;
    unit++;
  }
  return `${digits(value, unit === 0)} ${units[unit]}`;
}

/** Three digits, without a zero at the end that says nothing. */
function digits(value: number, whole: boolean): string {
  if (whole || value >= 99.95) return String(Math.round(value));
  return value.toFixed(value >= 9.995 ? 1 : 2).replace(/\.?0+$/, '');
}

/** 1 is one whole CPU. */
export function percent(fraction: number): string {
  const value = fraction * 100;
  return `${value >= 99.95 ? Math.round(value) : value.toFixed(1)}%`;
}

export const count = (value: number): string => value.toLocaleString('en-US');

export const plural = (value: number, one: string, many = `${one}s`): string => `${count(value)} ${value === 1 ? one : many}`;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Short, for tables: `48 s`, `12 min`, `3 h`, `5 days`. */
export function duration(ms: number): string {
  if (ms < MINUTE) return `${Math.max(0, Math.floor(ms / SECOND))} s`;
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min`;
  if (ms < 2 * DAY) return `${Math.floor(ms / HOUR)} h`;
  return `${Math.floor(ms / DAY)} days`;
}

/** How long something took: `0.4 s`, `14 s`, `2 min 5 s`. */
export function took(ms: number): string {
  if (ms < 9.95 * SECOND) return `${(Math.max(0, ms) / SECOND).toFixed(1)} s`;
  const seconds = Math.round(ms / SECOND);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`;
}

/** A clock that runs: `8 s`, `1 min 12 s`. It has no fractions, which nobody could read. */
export function counted(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / SECOND));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export const ago = (ms: number): string => (ms < 5 * SECOND ? 'just now' : `${duration(ms)} ago`);

const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'long' });

/** As somebody would say it: `4 min ago`, `yesterday`, `on Monday`, `on 12 Nov`, `on 12 Nov 2025`. */
export function when(ms: number, now = Date.now()): string {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (ms >= midnight || now - ms < 6 * HOUR) return ago(now - ms);
  if (ms >= midnight - DAY) return 'yesterday';
  if (ms >= midnight - 6 * DAY) return `on ${weekday.format(ms)}`;
  const year = new Date(ms).getFullYear();
  return `on ${day.format(ms)}${year === new Date(now).getFullYear() ? '' : ` ${year}`}`;
}

const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });

/** `14:02:31`, and with the day if it was not today. */
export function time(ms: number, now = Date.now()): string {
  const date = new Date(ms);
  return new Date(now).toDateString() === date.toDateString() ? clock.format(date) : `${day.format(date)}, ${clock.format(date)}`;
}

/** `14:02:31.482`, for logs. */
export function exactTime(ms: number, fraction = true): string {
  const text = clock.format(ms);
  return fraction ? `${text}.${String(Math.floor(ms) % 1000).padStart(3, '0')}` : text;
}

const LETTERS: Record<FileType, string> = { file: '-', directory: 'd', symlink: 'l', device: 'c', pipe: 'p', socket: 's' };

/** As in `ls -l`, for example `drwxr-xr-x`. */
export function permissions(type: FileType, mode: number): string {
  const special = [mode & 0o4000 ? 's' : '', mode & 0o2000 ? 's' : '', mode & 0o1000 ? 't' : ''];
  const three = [6, 3, 0].map((shift, i) => {
    const bits = mode >> shift;
    const run = bits & 1 ? special[i] || 'x' : special[i]?.toUpperCase() || '-';
    return `${bits & 4 ? 'r' : '-'}${bits & 2 ? 'w' : '-'}${run}`;
  });
  return LETTERS[type] + three.join('');
}

/** The part of an id that people use. */
export const shortId = (id: string): string => id.replace(/^sha256:/, '').slice(0, 12);
