// The patterns that VS Code has for files, such as `**/*.{ts,js}`.

/** Tells whether a path below a folder fits. If a folder fits, everything in it does. */
export function glob(pattern: string): RegExp {
  let depth = 0;
  const source = pattern.replaceAll(/\*\*\/|\*\*|\[!?[^\]/]+\]|[{},*?.+^$()|[\]\\]/g, (part) => {
    switch (part) {
      case '**/':
        return '(?:.*/)?';
      case '**':
        return '.*';
      case '*':
        return '[^/]*';
      case '?':
        return '[^/]';
      case '{':
        depth++;
        return '(?:';
      case '}':
        if (depth === 0) return '\\}';
        depth--;
        return ')';
      case ',':
        return depth > 0 ? '|' : ',';
    }
    return part.length > 1 ? part.replace(/^\[!/, '[^').replaceAll('\\', '\\\\') : `\\${part}`;
  });
  // Without an end, a brace is a normal character. Nobody means that, so then nothing fits.
  return depth > 0 ? /$^/ : new RegExp(`^(?:${source})(?:/.*)?$`);
}
