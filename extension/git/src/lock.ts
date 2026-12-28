// Git locks what it changes, with files such as `.git/index.lock`. If the tab, the browser or the PC ends in the middle of
// that, the file stays, and from then on Git refuses to change anything. On a PC this is rare, but people close tabs all
// the time, and nobody has to know this file. So the editor says what has happened.

/** What Git says then. VS Code's extension always asks for English. */
const REFUSAL = /Unable to create '([^'\n]+\.lock)': File exists/;

/** The lock that a command has found, or nothing if it failed for another reason. */
export const lockIn = (stderr: string | undefined): string | undefined => REFUSAL.exec(stderr ?? '')?.[1];

export interface Around {
  /** When the file has changed, in milliseconds. Nothing if it is gone. */
  changedAt(path: string): Promise<number | undefined>;
  /** When the container has started. No program in it is older. */
  startedAt(): Promise<number>;
  ask(): Promise<boolean>;
  remove(path: string): Promise<void>;
}

/**
 * Runs a command of Git. If a lock from before the start of the container is in its way, and somebody agrees, the lock goes and
 * the command runs again. Another lock can belong to a Git that is working now, for example in a terminal.
 */
export async function withoutOldLocks<T>(run: () => Promise<T>, around: Around): Promise<T> {
  for (const removed = new Set<string>(); ; ) {
    try {
      return await run();
    } catch (error) {
      const lock = lockIn((error as { stderr?: string }).stderr);
      if (!lock || removed.has(lock)) throw error;
      const [changed, started] = await Promise.all([around.changedAt(lock), around.startedAt()]).catch(() => []);
      if (changed === undefined || started === undefined || changed >= started) throw error;
      // One end can leave several of them, and one answer is enough.
      if (removed.size === 0 && !(await around.ask())) throw error;
      await around.remove(lock);
      removed.add(lock);
    }
  }
}
