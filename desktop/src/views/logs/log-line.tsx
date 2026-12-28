import { memo } from 'react';
import type { Style } from '../../model/ansi.ts';
import type { LogLine, LogSource } from '../../model/logs.ts';
import { exactTime } from '../../model/format.ts';
import { placesIn, type LinePlace } from '../../model/places.ts';
import { classes } from '../../ui/classes.ts';
import { IconButton } from '../../ui/button.tsx';
import styles from './logs.module.css';

interface LineProps {
  line: LogLine;
  /** How many rows it needs. */
  rows: number;
  search: RegExp | undefined;
  times: boolean;
  /** As in the list. */
  names: number;
  onLink(address: string, source: LogSource | undefined): void;
  onFile(place: LinePlace, source: LogSource | undefined): void;
  /** Only while a filter hides the lines around this one. */
  onContext?: ((line: LogLine) => void) | undefined;
  marked: boolean;
}

export const Line = memo(function Line({ line, rows, search, times, names, onLink, onFile, onContext, marked }: LineProps) {
  const { source } = line;
  if (line.event) {
    return (
      <div className={classes(styles.event, line.event === 'failure' && styles.failure)}>
        <span>{source ? `${source.name}: ${line.text}` : line.text}</span>
        <time>{exactTime(line.time!, false)}</time>
      </div>
    );
  }
  return (
    <div className={classes(styles.line, source ? styles.ofSource : line.stderr && styles.stderr, marked && styles.marked)} style={{ height: rows * ROW }}>
      {times && <time>{(line.time === undefined ? '' : exactTime(line.time)).padEnd(TIME)}</time>}
      {source && <span style={{ color: colorOf(source) }}>{shortened(source.name).padEnd(nameWidth(names))}</span>}
      {parts(line, search).map(({ text, style, found, address, place }, i) =>
        address || place ? (
          <a
            key={i}
            href={address ?? `#${text}`}
            data-found={found || undefined}
            style={toCss(style)}
            onClick={(event) => {
              event.preventDefault();
              if (address) onLink(address, source);
              else onFile(place!, source);
            }}
          >
            {text}
          </a>
        ) : style || found ? (
          <span key={i} data-found={found || undefined} style={toCss(style)}>
            {text}
          </span>
        ) : (
          text
        ),
      )}
      {onContext && <IconButton icon="unnamed" label="Show the lines around it" small className={styles.context} onClick={() => onContext(line)} />}
    </div>
  );
});

/** In pixels. The lines are where this number says, so the style sheet uses it too. */
export const ROW = 18;
/** In letters: `14:02:31.482` and a space. */
export const TIME = 13;
const LONGEST_NAME = 16;

const shortened = (name: string) => (name.length > LONGEST_NAME ? `${name.slice(0, LONGEST_NAME - 1)}…` : name);

/** How many letters the names need, with the line behind them. */
export const nameWidth = (longest: number): number => (longest > 0 ? Math.min(longest, LONGEST_NAME) + 2 : 0);

/** In the order of Docker Compose. */
const COLORS = ['Cyan', 'Yellow', 'Green', 'Magenta', 'Blue', 'BrightCyan', 'BrightYellow', 'BrightGreen', 'BrightMagenta', 'BrightBlue'];
export const colorOf = ({ index }: LogSource): string => `var(--vscode-terminal-ansi${COLORS[index % COLORS.length]})`;

interface Part {
  text: string;
  style: Style | undefined;
  found: boolean;
  address: string | undefined;
  place: LinePlace | undefined;
}

const ADDRESS = /\bhttps?:\/\/[^\s"'<>`]+[^\s"'<>`.,;:!?)\]}]/g;

/** Cuts a line where its color changes, and where a match, an address or a place in a file begins or ends. */
export function parts({ text, spans }: Pick<LogLine, 'text' | 'spans'>, search: RegExp | undefined): Part[] {
  const found = search ? ranges(text, search) : [];
  const addresses = text.includes('://') ? ranges(text, ADDRESS) : [];
  const places = placesIn(text);
  if (!spans && !found.length && !addresses.length && !places.length) return [{ text, style: undefined, found: false, address: undefined, place: undefined }];
  const cuts = [...new Set([0, ...(spans ?? []).map(({ at }) => at), ...found.flat(), ...addresses.flat(), ...places.flatMap(({ from, to }) => [from, to]), text.length])].sort((a, b) => a - b);
  const inside = (list: [number, number][], at: number) => list.find(([from, to]) => from <= at && at < to);
  return cuts.slice(0, -1).map((from, i) => {
    const address = inside(addresses, from);
    return {
      text: text.slice(from, cuts[i + 1]),
      style: spans?.findLast(({ at }) => at <= from)?.style,
      found: !!inside(found, from),
      address: address && text.slice(...address),
      place: address ? undefined : places.find((place) => place.from <= from && from < place.to)?.place,
    };
  });
}

/** Nobody can see more matches in one line. */
const MOST_FOUND = 200;

function ranges(text: string, regex: RegExp): [number, number][] {
  const list: [number, number][] = [];
  // The filter has used the same expression, and `matchAll` goes on where it was.
  regex.lastIndex = 0;
  for (const { index, 0: match } of text.matchAll(regex)) {
    if (match) list.push([index, index + match.length]);
    if (list.length >= MOST_FOUND) break;
  }
  return list;
}

function toCss(style: Style | undefined): React.CSSProperties | undefined {
  if (!style) return undefined;
  const { color, background, bold, dim, italic, underline, strike, inverse } = style;
  return {
    color: inverse ? (background ?? 'var(--ground)') : color,
    background: inverse ? (color ?? 'var(--text)') : background,
    fontWeight: bold ? 600 : undefined,
    opacity: dim ? 0.6 : undefined,
    fontStyle: italic ? 'italic' : undefined,
    textDecoration: underline || strike ? `${underline ? 'underline' : ''} ${strike ? 'line-through' : ''}` : undefined,
  };
}
