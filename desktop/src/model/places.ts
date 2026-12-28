// Places in files, as compilers and programs write them into their output: `src/app.ts:12:5`.

export interface LinePlace {
  /** Relative ones begin in the folder where the program was started. */
  path: string;
  line: number;
  column?: number;
}

/** Without a list, `db.internal:5432` would be a file too. */
const ENDINGS = '[cm]?[jt]sx?|astro|c|cc|clj|conf|cpp|cs|css|dart|erl|exs?|fs|go|graphql|h|hpp|hs|html|ini|java|json|jl|kts?|less|lua|md|ml|mm?|php|pl|proto|py|rb|rs|sass|scala|scss|sh|sql|svelte|swift|toml|vue|xml|ya?ml|zig';
const PATH = String.raw`(?:\.{0,2}/)?(?:[\w@.+~-]+/)*[\w@.+~-]+\.(?:${ENDINGS})`;

const PATTERNS = [
  // Most of them, also in the traces of Node.js and Ruby. Something in front means that it is part of an address or a module.
  new RegExp(String.raw`(?<![\w:/.@+~-])(?:file://)?(?<path>${PATH}):(?<line>\d+)(?::(?<column>\d+))?(?![\w.])`, 'g'),
  // TypeScript and .NET.
  new RegExp(String.raw`(?<![\w:/.@+~-])(?<path>${PATH})\((?<line>\d+),(?<column>\d+)\)`, 'g'),
  // Python, which gives every path in quotes.
  /(?<=File ")(?<path>[^"<>]+)", line (?<line>\d+)/g,
  // PHP.
  /(?<=\bin )(?<path>\/[^"<>:]+?\.php) on line (?<line>\d+)/g,
];

/** Java only says the name of the file, and nobody knows its folder. */
const HAS_NO_FOLDER = /^[^/]+\.(java|kts?|scala)$/;

export function placesIn(text: string): { from: number; to: number; place: LinePlace }[] {
  // Most lines have none, and this is much faster.
  if (!/\d/.test(text) || !/[/.]/.test(text)) return [];
  const found = PATTERNS.flatMap((pattern) =>
    [...text.matchAll(pattern)].flatMap(({ index, 0: match, groups }) => {
      const { path = '', line, column } = groups!;
      if (HAS_NO_FOLDER.test(path)) return [];
      return [{ from: index, to: index + match.length, place: { path, line: Number(line), ...(column && { column: Number(column) }) } }];
    }),
  );
  return found.sort((a, b) => a.from - b.from).filter(({ from }, i, all) => i === 0 || all[i - 1]!.to <= from);
}

/** The path from the root, for a program that was started in `folder`. */
export function resolvePath(folder: string | undefined, path: string): string {
  const parts: string[] = [];
  for (const part of (path.startsWith('/') ? path : `${folder ?? ''}/${path}`).split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return `/${parts.join('/')}`;
}
