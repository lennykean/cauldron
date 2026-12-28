// `readline`: only the lines of a stream.

import { EventEmitter } from 'events';
import type { Readable } from 'stream';

class Interface extends EventEmitter {
  constructor(input: Readable) {
    super();
    let rest = '';
    input.on('data', (data) => {
      const lines = (rest + String(data)).split(/\r?\n/);
      rest = lines.pop()!;
      for (const line of lines) this.emit('line', line);
    });
    input.once('end', () => {
      if (rest) this.emit('line', rest);
      this.close();
    });
  }

  close(): void {
    this.emit('close');
  }
}

export const createInterface = ({ input }: { input: Readable }) => new Interface(input);
export default { createInterface, Interface };
