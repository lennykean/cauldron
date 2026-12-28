// Records what a page shows as a video. Chrome sends a picture each time something has changed.
//
// Chrome also has a recorder of its own (`page.record` in Puppeteer). Its videos are AV1, which not every browser
// and not every page for videos can show.
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CDPSession, Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';

export interface Size {
  width: number;
  height: number;
}

export class Film {
  readonly #folder: string;
  readonly #size: Size;
  readonly #sessions: CDPSession[] = [];
  /** The time of each picture, in seconds. */
  readonly #times: number[] = [];

  /** The pictures are kept in a folder until the film is done. `size` is that of the video, in pixels. */
  constructor(folder: string, size: Size) {
    this.#folder = folder;
    this.#size = size;
    mkdirSync(folder, { recursive: true });
  }

  /** Films this page from now on, and no other one. */
  async follow(page: Page): Promise<void> {
    await this.#cut();
    const session = await page.createCDPSession();
    this.#sessions.push(session);
    session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
      this.#times.push(metadata.timestamp ?? Date.now() / 1000);
      writeFileSync(this.#picture(this.#times.length - 1), Buffer.from(data, 'base64'));
      // It waits for this before it sends the next one. The page may be closed already.
      session.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    });
    await session.send('Page.startScreencast', { format: 'jpeg', quality: 92, everyNthFrame: 1 });
  }

  /** Writes the video, and deletes the pictures. Needs ffmpeg. */
  async finish(file: string): Promise<void> {
    await this.#cut();
    if (!this.#times.length) return;
    const end = Date.now() / 1000;
    const pictures = this.#times.map((time, index) => {
      const seconds = Math.max(0.001, (this.#times[index + 1] ?? end) - time);
      return `file '${this.#picture(index)}'\nduration ${seconds.toFixed(4)}`;
    });
    const list = join(this.#folder, 'list.txt');
    // ffmpeg does not count the last duration, unless the picture comes again.
    writeFileSync(list, `${pictures.join('\n')}\nfile '${this.#picture(this.#times.length - 1)}'\n`);
    const { width, height } = this.#size;
    // The first pictures of a new tab can have another size.
    const filter = `fps=30,scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:-1:-1`;
    const args = ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-vf', filter, '-c:v', 'libx264', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file];
    const [code] = await once(spawn('ffmpeg', args, { stdio: ['ignore', 'inherit', 'inherit'] }), 'close');
    if (code !== 0) throw new Error(`ffmpeg ended with ${code}. The pictures are in ${this.#folder}`);
    rmSync(this.#folder, { recursive: true });
  }

  #picture(index: number): string {
    return join(this.#folder, `${String(index).padStart(6, '0')}.jpg`);
  }

  async #cut(): Promise<void> {
    const session = this.#sessions.pop();
    await session?.send('Page.stopScreencast').catch(() => {});
    await session?.detach().catch(() => {});
  }
}
