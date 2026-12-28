// VS Code's own icons, see https://github.com/microsoft/vscode-codicons.
import chevron from '@vscode/codicons/src/icons/chevron-right.svg?raw';
import close from '@vscode/codicons/src/icons/close.svg?raw';
import error from '@vscode/codicons/src/icons/error.svg?raw';
import info from '@vscode/codicons/src/icons/info.svg?raw';
import logs from '@vscode/codicons/src/icons/output.svg?raw';
import start from '@vscode/codicons/src/icons/play.svg?raw';
import stop from '@vscode/codicons/src/icons/debug-stop.svg?raw';
import remove from '@vscode/codicons/src/icons/trash.svg?raw';
import running from '@vscode/codicons/src/icons/circle-filled.svg?raw';
import notRunning from '@vscode/codicons/src/icons/circle.svg?raw';

import type { ToolbarState } from '../toolbar-state.ts';

const icons = { chevron, close, error, info, logs, start, stop, remove, running, notRunning };

/** Only decoration. The text next to it, or the name of the button, says what it means. */
export function Icon({ name, className = '' }: { name: keyof typeof icons; className?: string }) {
  return <span className={`icon ${className}`} aria-hidden="true" dangerouslySetInnerHTML={{ __html: icons[name] }} />;
}

export function IconButton({ icon, label, ...props }: { icon: keyof typeof icons; label: string } & React.ComponentProps<'button'>) {
  return (
    <button type="button" className="icon-button" aria-label={label} title={label} {...props}>
      <Icon name={icon} />
    </button>
  );
}

export function PotGlyph({ state }: { state: ToolbarState }) {
  return (
    <img
      className="pot-glyph"
      src={`icons/${state}-16.png`}
      srcSet={`icons/${state}-16.png 1x, icons/${state}-32.png 2x`}
      width={16}
      height={16}
      alt=""
      aria-hidden="true"
    />
  );
}
