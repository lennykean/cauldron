// Types into a terminal like a person: waits for an answer before the next line.

export interface Typing {
  /** Waits until the program has printed this, since the last time something was typed. */
  after: string;
  type: string;
}

/**
 * Returns a function that gets each piece of output, and returns what to type now. Call it
 * once with an empty text at the start.
 */
export function typist(steps: Typing[]): (output: string) => string[] {
  const left = [...steps];
  let seen = '';
  return (output) => {
    seen += output;
    const typed: string[] = [];
    while (left.length) {
      const at = seen.indexOf(left[0].after);
      if (at < 0) break;
      seen = seen.slice(at + left[0].after.length);
      typed.push(left.shift()!.type);
    }
    return typed;
  };
}
