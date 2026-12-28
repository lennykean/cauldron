// Git starts an editor when a message is missing, and waits for its end. Here, the editor is a line of shell: it
// says on its error output which file it is about, and waits for a line of input. So it needs nothing in the image.

import type { Program } from './environment.ts';

const MARK = 'cauldron-edit ';

/** For `GIT_EDITOR`. Git adds the path of the file, and gives it to a shell. */
export const EDITOR = `edit() { echo "${MARK}$1" >&2; read -r _; }; edit`;

/**
 * Returns the error output of a program that Git may ask for an editor, without these questions. `edit` shows a
 * file, and resolves when Git can go on.
 */
export function answerEditor({ stdin, stderr }: Pick<Program, 'stdin' | 'stderr'>, edit: (path: string) => Promise<unknown>): ReadableStream<Uint8Array> {
  const input = stdin.getWriter();
  // If the program has ended, nobody waits for an answer.
  input.closed.catch(() => {});
  let rest = '';

  const answer = async (path: string) => {
    try {
      await edit(path);
      await input.write(Buffer.from('\n'));
    } catch (error) {
      console.error(`Nobody could edit ${path}.`, error);
      // Then Git gives up.
      input.close().catch(() => {});
    }
  };

  return stderr.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, output) {
      const lines = (rest + Buffer.from(bytes).toString('latin1')).split(/(?<=\n)/);
      // The end of the question can still be missing. Everything else goes on at once, also half a line.
      const last = lines.at(-1)!;
      rest = !last.endsWith('\n') && (MARK.startsWith(last) || last.startsWith(MARK)) ? lines.pop()! : '';
      for (const line of lines) {
        const text = Buffer.from(line, 'latin1');
        if (line.startsWith(MARK)) void answer(text.toString().slice(MARK.length).trimEnd());
        else output.enqueue(text);
      }
    },
    flush(output) {
      if (rest) output.enqueue(Buffer.from(rest, 'latin1'));
    },
  }));
}
