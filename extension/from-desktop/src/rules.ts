// What a project may say to these extensions.

const SAFE = /^[\w@%+=:,./-]+$/;

/**
 * What has to stand between two single quotes of a shell, so that it is one word. Nothing if the text needs no quotes.
 * VS Code only quotes what has a space, but a script can also be called `$(…)`. The two quotes in `$''{` are nothing for
 * a shell, and without them VS Code would put a value there, or even run a command for it.
 */
export const betweenQuotes = (text: string): string | undefined => (SAFE.test(text) ? undefined : text.replaceAll("'", "'\\''").replaceAll('${', () => "$''{"));

type Settings = Record<string, { enum?: unknown[]; default?: unknown }>;

export interface Manifest {
  contributes?: { configuration?: { properties?: Settings } | { properties?: Settings }[] };
}

/**
 * The settings of a project can have any text, and VS Code only underlines what is not in the list of package.json.
 * `npm.packageManager` would come into a shell like this. So another value counts as none.
 */
export function onlyListed({ contributes }: Manifest): (name: string, value: unknown) => unknown {
  const settings: Settings = Object.assign({}, ...[contributes?.configuration ?? []].flat().map(({ properties }) => properties));
  return (name, value) => {
    const setting = settings[name];
    return setting?.enum && !setting.enum.includes(value) ? setting.default : value;
  };
}
