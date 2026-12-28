// Messages of a language server, through the input and output of its program.

import { ReadableStreamMessageReader, WriteableStreamMessageWriter, type MessageTransports } from 'vscode-languageclient/browser';
import type { Program } from '../../container-tools/api.ts';

type Listener = () => void;
const nothing = { dispose: () => {} };

export function messagesOf({ stdin, stdout }: Pick<Program, 'stdin' | 'stdout'>): MessageTransports {
  const closed = new Set<Listener>();
  const onClose = (listener: Listener) => {
    closed.add(listener);
    return { dispose: () => closed.delete(listener) };
  };
  const reader = new ReadableStreamMessageReader({
    onData(listener) {
      const read = async () => {
        for await (const data of stdout as unknown as AsyncIterable<Uint8Array>) listener(data);
      };
      // The client hears from `onClose` that it is over, whatever the reason is.
      read().catch(() => {}).finally(() => closed.forEach((one) => one()));
      return nothing;
    },
    onClose,
    onEnd: () => nothing,
    onError: () => nothing,
  });
  const input = stdin.getWriter();
  const encoder = new TextEncoder();
  const writer = new WriteableStreamMessageWriter({
    write: (data) => input.write(typeof data === 'string' ? encoder.encode(data) : data),
    end: () => void input.close().catch(() => {}),
    onClose: () => nothing,
    onEnd: () => nothing,
    onError: () => nothing,
  });
  return { reader, writer };
}
