// Node's `process`. The one of the page's worker would say "browser".

export const process = {
  platform: 'linux',
  arch: 'arm64',
  /** The variables of the open container. main.ts fills them in. */
  env: {} as Record<string, string | undefined>,
  /** Only used in variables for askpass, which child_process.ts replaces. */
  execPath: '/opt/cauldron/bin/node',
  version: 'v24.0.0',
  versions: {},
  argv: [] as string[],
  cwd: () => '/',
  nextTick(callback: (...args: unknown[]) => void, ...args: unknown[]): void {
    queueMicrotask(() => callback(...args));
  },
  on: () => process,
  emitWarning: (warning: unknown) => console.warn(warning),
};
export default process;
export const { platform, env, nextTick } = process;
