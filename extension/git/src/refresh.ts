// When Git looks at the files again.
//
// VS Code waits a second after the last change, and does nothing for five more after each look. It also leaves out
// what changes while Git works. That spares a disk that is slow, but it shows: a commit in the terminal takes
// seconds to arrive in the editor. Here, a look takes a few hundredths of a second in most projects, so how long to
// wait depends on how long the last one took. The engine's news about changes come in groups already.

import type { Repository } from 'vscode-git/repository';

export const isIn = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith('/') ? folder : `${folder}/`);

/** Git may be busy with looking for a quarter of the time while a build writes files. */
const PAUSE = 3;
/** What a build writes is ignored in most projects. Git can still follow a file there, but it can wait. In milliseconds. */
const PAUSE_IF_IGNORED = 5000;

type Refreshed = Pick<Repository, 'root' | 'dotGit' | 'whenIdleAndFocused' | 'status' | 'checkIgnore'>;

export class Refresh {
  readonly #repository: Refreshed;
  /** Where something has changed since the last look. */
  #changed = new Set<string>();
  /** The next look comes, and will see what changes until then. */
  #isComing = false;
  /** Ends when Git may look again. */
  #busy: Promise<void> = Promise.resolve();
  #late: ReturnType<typeof setTimeout> | undefined;

  constructor(repository: Refreshed) {
    this.#repository = repository;
  }

  async changedIn(path: string): Promise<void> {
    this.#changed.add(path);
    if (this.#isComing) return;
    this.#isComing = true;
    await this.#busy;
    await this.#repository.whenIdleAndFocused();
    // What changes from now on may be too late for this look, so it asks for the next one.
    this.#isComing = false;
    const changed = [...this.#changed];
    this.#changed.clear();
    this.#busy = this.#lookAt(changed).catch((error) => console.error('Git could not look at the files.', error));
  }

  async #lookAt(changed: string[]): Promise<void> {
    if (await this.#isIgnored(changed)) {
      this.#late ??= setTimeout(() => void this.changedIn(this.#repository.root), PAUSE_IF_IGNORED);
      return;
    }
    clearTimeout(this.#late);
    this.#late = undefined;
    const start = Date.now();
    await this.#repository.status();
    await sleep(PAUSE * (Date.now() - start));
  }

  async #isIgnored(paths: string[]): Promise<boolean> {
    const { root, dotGit } = this.#repository;
    if (paths.some((path) => path === root || isIn(path, dotGit.commonPath ?? dotGit.path) || isIn(path, dotGit.path))) return false;
    const ignored = await this.#repository.checkIgnore(paths).catch(() => new Set());
    return paths.every((path) => ignored.has(path));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
