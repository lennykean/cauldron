// The colors of real themes: the variables `--vscode-...` that the editor's page has with each of them.

const files = import.meta.glob<Theme>('../../themes/*.json', { import: 'default' });

interface Theme {
  kind: string;
  variables: Record<string, string>;
}

export const themeNames = Object.keys(files).map((path) => /([^/]+)\.json$/.exec(path)![1]!);

/** The kind of font that VS Code uses on each system. */
const fonts = {
  '--vscode-font-family': "-apple-system, BlinkMacSystemFont, 'Segoe WPC', 'Segoe UI', system-ui, Ubuntu, 'Droid Sans', sans-serif",
  '--vscode-font-size': '13px',
  '--vscode-font-weight': 'normal',
  '--vscode-editor-font-family': "Menlo, Monaco, 'Courier New', monospace",
  '--vscode-editor-font-size': '12px',
};

export const loadTheme = (name: string): Promise<Theme> => (files[`../../themes/${name}.json`] ?? Object.values(files)[0]!)();

/** Sets the variables and attributes in the same places as VS Code. */
export function applyTheme({ document }: Pick<Window, 'document'>, name: string, { kind, variables }: Theme): void {
  document.documentElement.style.cssText = Object.entries({ ...fonts, ...variables }).map(([name, value]) => `${name}: ${value};`).join(' ');
  const setKind = () => {
    document.body.dataset.vscodeThemeKind = kind;
    document.body.dataset.vscodeThemeId = name;
  };
  if (document.body) setKind();
  else document.addEventListener('DOMContentLoaded', setKind);
}
