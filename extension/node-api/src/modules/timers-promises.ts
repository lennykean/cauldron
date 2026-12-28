// `timers/promises`

export const setTimeout = <T>(ms?: number, value?: T, { signal }: { signal?: AbortSignal } = {}) =>
  new Promise<T | undefined>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => resolve(value), ms);
    signal?.addEventListener('abort', () => {
      globalThis.clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
export const setImmediate = <T>(value?: T) => setTimeout(0, value);
export default { setTimeout, setImmediate };
