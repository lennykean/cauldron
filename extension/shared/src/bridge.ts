// What the user has to run for cauldron-bridge, and what it prints. bridge/README.md describes both.

/** Where cauldron-bridge is, and the token that lets the page in. */
export interface BridgeAddress {
  /** Without it, the bridge is at its usual port on this PC. */
  url?: string;
  token: string;
}

/**
 * The command that starts it for a page with this origin. The token is not an argument, because other programs on
 * the PC can see those.
 */
export function bridgeCommand(origin: string, { url, token }: BridgeAddress, isWindows: boolean): string {
  const port = url && new URL(url).port;
  const command = `cauldron-bridge --origin ${origin}${port ? ` --port ${port}` : ''}`;
  return isWindows ? `$env:CAULDRON_BRIDGE_TOKEN='${token}'; ${command}` : `CAULDRON_BRIDGE_TOKEN=${token} ${command}`;
}

export function installedBridgePath(isWindows: boolean): string {
  return isWindows ? String.raw`$env:LOCALAPPDATA\Cauldron\bin\cauldron-bridge.exe` : '$HOME/.local/bin/cauldron-bridge';
}

/** The installer leaves PATH alone. Keep the host's environment and options on the command. */
export function installedBridgeCommand(command: string, isWindows: boolean): string {
  const program = `${isWindows ? '& ' : ''}"${installedBridgePath(isWindows)}"`;
  return command.replace(/(^| )cauldron-bridge(?= --origin )/, `$1${program}`);
}

/**
 * Reads what somebody has pasted: a token, or everything that the bridge has printed. It prints a token only if it
 * has made it, and then it has 32 digits. In a field for one line, the next line follows without a space.
 */
export function readBridgeAddress(text: string): BridgeAddress | undefined {
  const url = /wss?:\/\/[^\s/]+\//.exec(text)?.[0];
  const token = /Token: ([0-9a-f]{32})/.exec(text)?.[1] ?? text.trim();
  return /^\S{16,}$/.test(token) ? { url, token } : undefined;
}
