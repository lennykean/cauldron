import type { CauldronClient, ProgramConnection } from '@cauldron/api-client';
import type { Environment } from '../../api.ts';
import { randomText } from '../random.ts';

/** A real, same-user process for the lifetime of this editor's IDE port. The command
 * socket can come and go without rewriting a lock on the just-checkpointed disk.
 * Only the local host has the other end. Restore drops those connections, unlike
 * the stdin of a restored exec. Close stdin now, so nc waits for the host alone. */
export async function registerEditor(cauldron: Pick<CauldronClient, 'listen'>, environment: Pick<Environment, 'container' | 'spawn'>, signal: AbortSignal): Promise<number> {
  const { port, connections } = await cauldron.listen(environment.container, { port: 0 }, { signal });
  const pending = connections.getReader();
  const marker = randomText();
  let peer: ProgramConnection | undefined;
  let reply: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const stopped = Promise.withResolvers<never>();
  const close = () => {
    void pending.cancel().catch(() => {});
    void reply?.cancel().catch(() => {});
    void peer?.writable.close().catch(() => {});
    stopped.reject(new Error('Editor registration stopped.'));
  };
  signal.addEventListener('abort', close, { once: true });
  const timeout = setTimeout(close, 5000);
  try {
    signal.throwIfAborted();
    const program = environment.spawn('/opt/cauldron/bin/busybox', ['nc', '127.0.0.1', String(port)]);
    void program.stdout.cancel().catch(() => {});
    void program.stderr.cancel().catch(() => {});
    const input = program.stdin.getWriter();
    const handshake = async () => {
      await input.write(new TextEncoder().encode(marker));
      await input.close();
      peer = (await pending.read()).value;
      if (!peer) throw new Error('Editor registration unavailable.');
      reply = peer.readable.getReader();
      let heard = '';
      while (heard.length < marker.length) {
        const part = await reply.read();
        if (part.done) break;
        heard += new TextDecoder().decode(part.value);
      }
      if (heard !== marker) throw new Error('Unknown editor registration.');
      signal.throwIfAborted();
      return program.pid;
    };
    void program.ended.then(close, close);
    return await Promise.race([handshake(), stopped.promise]);
  } catch (error) {
    signal.removeEventListener('abort', close);
    stopped.promise.catch(() => {});
    close();
    throw error;
  } finally {
    clearTimeout(timeout);
    void pending.cancel().catch(() => {});
  }
}
