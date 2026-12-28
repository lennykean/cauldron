// The side of bridge.ts that runs in the page: it only starts the worker and passes calls on.
import { platform } from '#platform';

const worker = platform.startWorker('bridge-worker', { base: new URL('/dist/', location.href).href });
const waiting = new Map<number, PromiseWithResolvers<unknown>>();
let last = 0;
worker.onError((error) => console.error(error));
worker.listen(({ id, result, error }: { id: number; result: unknown; error?: string }) => {
  const { resolve, reject } = waiting.get(id)!;
  waiting.delete(id);
  if (error) reject(new Error(error));
  else resolve(result);
});

Object.assign(globalThis, {
  call(name: string, argument: unknown) {
    const answer = Promise.withResolvers<unknown>();
    waiting.set(++last, answer);
    worker.post({ id: last, name, argument });
    return answer.promise;
  },
});
