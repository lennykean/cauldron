import { useEffect, useRef } from 'react';
import type { MachineRecorder } from '../model/machine.ts';
import type { Series } from '../model/series.ts';
import { css, heat, whenThemeChanges } from './colors.ts';
import { heatOf } from './heat.ts';

const BAR = 2;
const PITCH = 3;

/** Whoever waits needs a little time now and then. That is no heat. */
const COLD = 0.03;

/** CPU time of the last while as small flames. The highest one is a whole CPU. Several series are added up. */
export function Flames({ recorder, series, width = 60, height = 14, span = 30_000 }: { recorder: MachineRecorder; series: () => readonly (Series | undefined)[]; width?: number; height?: number; span?: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const draw = () => {
      const element = canvas.current!;
      const density = devicePixelRatio;
      const [w, h] = [Math.round(width * density), Math.round(height * density)];
      if (element.width !== w || element.height !== h) [element.width, element.height] = [w, h];
      const pen = element.getContext('2d')!;
      pen.setTransform(density, 0, 0, density, 0, 0);
      pen.clearRect(0, 0, width, height);
      const data = series();
      const bars = Math.floor((width + PITCH - BAR) / PITCH);
      const step = span / bars;
      // Steps begin at round times. Otherwise all bars would tremble with each new value.
      const end = Math.ceil((recorder.latest.get()?.machine.time ?? 0) / step) * step;
      for (let i = 0; i < bars; i++) {
        const from = end - (bars - i) * step;
        const known = data.flatMap((series) => series?.read(from, from + step)?.mean ?? []);
        const cpu = known.length > 0 ? known.reduce((sum, mean) => sum + mean, 0) : undefined;
        const size = cpu === undefined ? 0 : Math.max(1, heatOf(cpu) * height);
        pen.fillStyle = cpu === undefined ? css(heat(0), 0.25) : css(heat(cpu < COLD ? 0 : heatOf(cpu)));
        pen.fillRect(i * PITCH, height - (size || 1), BAR, size || 1);
      }
    };
    draw();
    const stops = [recorder.latest.subscribe(draw), whenThemeChanges(draw)];
    return () => stops.forEach((stop) => stop());
  }, [recorder, series, width, height, span]);
  return <canvas ref={canvas} style={{ width, height }} aria-hidden />;
}
