import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Cell } from '../model/cell.ts';
import { duration, time } from '../model/format.ts';
import { roundUp } from '../model/scale.ts';
import type { Series } from '../model/series.ts';
import { useCell } from '../model/use-cell.ts';
import styles from './chart.module.css';
import { color, css, heat, whenThemeChanges } from './colors.ts';
import { heatOf } from './heat.ts';

export interface ChartLine {
  name: string;
  series: Series;
  /** A variable from tokens.css. */
  color: string;
}

interface ChartProps {
  title: string;
  /** One line needs no name. */
  lines: [ChartLine] | [ChartLine, ChartLine];
  /** Flames have the color of the heat that they stand for. */
  kind?: 'line' | 'flames';
  format(value: number): string;
  scale: 'decimal' | 'binary';
  /** The top of the chart is never below this. */
  least: number;
  /** Beside the value, for example a limit. */
  note?: string;
  /** How long the chart goes back. */
  span: number;
  now: number;
  /** The time that the pointer is at. All charts next to each other share it. */
  pointed: Cell<number | undefined>;
}

const STEP = 1000;

/** The course of one or two values until now. */
export function Chart({ title, lines, kind = 'line', format, scale, least, note, span, now, pointed }: ChartProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry!.contentRect.width, height: entry!.contentRect.height }));
    observer.observe(canvas.current!);
    return () => observer.disconnect();
  }, []);
  const [theme, setTheme] = useState(0);
  useEffect(() => whenThemeChanges(() => setTheme((count) => count + 1)), []);

  // Every point stands for as many seconds as fit between two pixels.
  const step = Math.max(STEP, Math.ceil(span / STEP / Math.max(1, size.width / 2)) * STEP);
  const end = Math.floor(now / step) * step + step;
  const data = useMemo(() => {
    const count = Math.ceil(span / step) + 1;
    return lines.map(({ series }) => Array.from({ length: count }, (_, i) => series.read(end - (count - i) * step, end - (count - i - 1) * step)?.mean));
  }, [lines, span, step, end, now]);
  const top = roundUp(Math.max(...data.flat().map((value) => value ?? 0)), scale, least);

  const at = useCell(pointed);
  const index = at === undefined ? undefined : Math.round(data[0]!.length - (end - at) / step - 0.5);
  const shown = data.map((values) => values[index === undefined || index < 0 ? values.length - 1 : Math.min(index, values.length - 1)] ?? (index === undefined ? values.at(-2) : undefined));

  useLayoutEffect(() => {
    const element = canvas.current!;
    const { width, height } = size;
    if (!width) return;
    [element.width, element.height] = [Math.round(width * devicePixelRatio), Math.round(height * devicePixelRatio)];
    const pen = element.getContext('2d')!;
    pen.scale(devicePixelRatio, devicePixelRatio);
    const plot = { pen, width, height, x: (i: number) => width - (data[0]!.length - 1 - i) * (step / span) * width, y: (value: number) => height - 1 - Math.min(1, value / top) * (height - 2) };
    pen.fillStyle = css(color('--vscode-foreground'), 0.09);
    for (const share of [0, 0.5, 1]) pen.fillRect(0, Math.round((height - 1) * share), width, 1);
    if (kind === 'flames') drawFlames(plot, data[0]!);
    else data.forEach((values, i) => drawLine(plot, values, lines[i]!.color));
    if (index !== undefined && index >= 0) {
      pen.fillStyle = css(color('--vscode-foreground'), 0.5);
      pen.fillRect(Math.round(plot.x(index)), 0, 1, height);
    }
  }, [size, data, top, kind, lines, span, step, index, theme]);

  return (
    <figure className={styles.chart}>
      <figcaption>
        <h2>{title}</h2>
        {lines.map((line, i) => (
          <span key={line.name} className={styles.value}>
            {lines.length > 1 && <i style={{ background: `var(${line.color})` }} />}
            {lines.length > 1 && line.name} <output>{shown[i] === undefined ? '–' : format(shown[i])}</output>
          </span>
        ))}
        {note && <span className={styles.note}>{note}</span>}
        {at !== undefined && <span className={styles.when}>{time(at)}</span>}
      </figcaption>
      <div className={styles.plot}>
        <canvas
          ref={canvas}
          role="img"
          aria-label={`${title}, the last ${duration(span)}. Now ${lines.map(({ name }, i) => `${name} ${shown[i] === undefined ? 'unknown' : format(shown[i])}`).join(', ')}`}
          onPointerMove={({ nativeEvent }) => pointed.set(end - step / 2 - (1 - nativeEvent.offsetX / size.width) * span)}
          onPointerLeave={() => pointed.set(undefined)}
        />
        <span className={styles.top}>{short(format(top))}</span>
        <span className={styles.middle}>{short(format(top / 2))}</span>
      </div>
      <div className={styles.times}>
        <span>{duration(span)} ago</span>
        <span>now</span>
      </div>
    </figure>
  );
}

/** `50.0%` is right for a value that changes, but not for a scale. */
const short = (text: string) => text.replace(/\.0(?=\D)/, '');

interface Plot {
  pen: CanvasRenderingContext2D;
  width: number;
  height: number;
  x(index: number): number;
  y(value: number): number;
}

function drawLine({ pen, height, x, y }: Plot, values: (number | undefined)[], token: string): void {
  const ink = color(token);
  // A gap in the values is a gap in the line.
  for (const part of runs(values)) {
    const path = new Path2D();
    for (const [i, value] of part) path.lineTo(x(i), y(value));
    const area = new Path2D(path);
    area.lineTo(x(part.at(-1)![0]), height);
    area.lineTo(x(part[0]![0]), height);
    pen.fillStyle = css(ink, 0.1);
    pen.fill(area);
    pen.strokeStyle = css(ink);
    pen.lineWidth = 1.75;
    pen.lineJoin = 'round';
    pen.stroke(path);
  }
}

function runs(values: (number | undefined)[]): [number, number][][] {
  const all: [number, number][][] = [[]];
  values.forEach((value, i) => (value === undefined ? all.at(-1)!.length && all.push([]) : all.at(-1)!.push([i, value])));
  return all.filter((run) => run.length);
}

const BAR = 2;
const PITCH = 3;

function drawFlames({ pen, width, height, x, y }: Plot, values: (number | undefined)[]): void {
  const pitch = x(1) - x(0);
  for (let left = width - BAR; left > -BAR; left -= PITCH) {
    // Between two values, a flame has the height of a line from one to the other.
    const place = values.length - 1 - (width - left - BAR / 2) / pitch;
    const [a, b] = [values[Math.floor(place)], values[Math.ceil(place)]];
    if (a === undefined || b === undefined) continue;
    const value = a + (b - a) * (place - Math.floor(place));
    pen.fillStyle = css(heat(heatOf(value)));
    const from = Math.min(y(value), height - 1);
    pen.fillRect(left, from, BAR, height - from);
  }
}
