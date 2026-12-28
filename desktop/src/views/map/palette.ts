import { color, heat, mix, type Color } from '../../ui/colors.ts';
import type { ClothStyle } from './renderer.ts';

/** What the pictures of containers and their connections are drawn with. */
export interface Palette {
  silk: Color;
  request: Color;
  reply: Color;
  bad: Color;
  /** The ground inside of a pot, and its rim. */
  pot: Color;
  rim: Color;
  bubble: Color;
  heat(value: number): Color;
  /** On light ground, light is ink, and nothing glows. */
  glows: boolean;
  cloth: ClothStyle;
}

/** From the theme that VS Code has now. */
export function readPalette(): Palette {
  const kind = document.body.dataset.vscodeThemeKind ?? '';
  const [isLight, isStrong] = [kind.endsWith('light'), kind.startsWith('vscode-high-contrast')];
  const [text, ground, strong] = [color('--text'), color('--ground'), color('--strong')];
  const request = isLight ? mix(strong, [0, 0, 0, 1], 0.6) : mix(strong, [1, 1, 1, 1], 0.7);
  const reply = color('--reply');
  return {
    silk: mix(ground, text, isStrong ? 1 : 0.8),
    request,
    reply,
    bad: color('--bad'),
    pot: mix(ground, text, isLight ? 0.035 : 0.055),
    rim: mix(ground, text, isStrong ? 1 : isLight ? 0.55 : 0.62),
    bubble: mix(ground, text, isLight ? 0.3 : 0.36),
    heat,
    glows: !isLight,
    cloth: { ink: text, request, reply, opacity: isStrong ? [0.3, 0.02, 0.8] : isLight ? [0.16, 0.02, 0.1] : [0.13, 0.02, 0.09] },
  };
}
