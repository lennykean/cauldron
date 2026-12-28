// The colors of the theme for canvas and WebGL, which do not know CSS variables.

/** Red, green, blue and opacity, each between 0 and 1. */
export type Color = readonly [red: number, green: number, blue: number, alpha: number];

let known = new Map<string, Color>();

/** The color of a variable from tokens.css or from VS Code. */
export function color(token: string): Color {
  let found = known.get(token);
  if (!found) known.set(token, (found = resolve(getComputedStyle(document.body).getPropertyValue(token).trim())));
  return found;
}

let pen: OffscreenCanvasRenderingContext2D | undefined;

/** The canvas can read every color that CSS has. */
function resolve(text: string): Color {
  pen ??= new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
  pen.clearRect(0, 0, 1, 1);
  pen.fillStyle = text || 'transparent';
  pen.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = pen.getImageData(0, 0, 1, 1).data;
  return [r! / 255, g! / 255, b! / 255, a! / 255];
}

export const mix = (a: Color, b: Color, share: number): Color => a.map((part, i) => part + (b[i]! - part) * share) as unknown as Color;

/** For the canvas. `opacity` is on top of the color's own. */
export function css([r, g, b, a]: Color, opacity = 1): string {
  return `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)} / ${(a * opacity).toFixed(3)})`;
}

/** For a heat between 0 and 1. */
export function heat(value: number): Color {
  const place = Math.min(1, Math.max(0, value)) * 4;
  const step = Math.min(3, Math.floor(place));
  return mix(color(`--heat-${step}`), color(`--heat-${step + 1}`), place - step);
}

const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;

/** Calls back when the user has chosen another theme. VS Code then changes the page's own style and the body's attributes. */
export function whenThemeChanges(callback: () => void): () => void {
  if (!observer) {
    observer = new MutationObserver(() => {
      known = new Map();
      for (const listener of listeners) listener();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
    observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-vscode-theme-kind', 'data-vscode-theme-id'] });
  }
  listeners.add(callback);
  return () => listeners.delete(callback);
}
