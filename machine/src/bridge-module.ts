// The TCP stack and TLS use the same compiled module, each with its own memory.
// WASI supplies rustls with time and cryptographic randomness. The module gets
// no access to files, environment variables or sockets.

import { platform } from '#platform';

let compiled: { url: string; module: Promise<WebAssembly.Module> } | undefined;

export function bridgeModule(base?: string): Promise<WebAssembly.Module> {
  const url = platform.wasmFile('bridge-client', base);
  if (url !== compiled?.url) {
    const module = platform.compile(url);
    compiled = { url, module };
    module.catch(() => {
      if (compiled?.module === module) compiled = undefined;
    });
  }
  return compiled.module;
}

function unused(): never {
  throw new Error('Unexpected bridge client import');
}

export function bridgeInstance(module: WebAssembly.Module, imports: WebAssembly.Imports): WebAssembly.Exports {
  const memory = () => (instance.exports.memory as WebAssembly.Memory).buffer;
  const instance: WebAssembly.Instance = new WebAssembly.Instance(module, {
    page: { send: unused, take: unused, give: unused, panicked: unused, datagram: unused,
      changed: unused, accepted: unused, pong: unused, undelivered: unused },
    tls: { clear: unused, encrypted: unused, failed: unused },
    ...imports,
    wasi_snapshot_preview1: {
      random_get(at: number, length: number) {
        for (let i = 0; i < length; i += 65536) {
          crypto.getRandomValues(new Uint8Array(memory(), at + i, Math.min(length - i, 65536)));
        }
        return 0;
      },
      clock_time_get(clock: number, _precision: bigint, at: number) {
        if (clock !== 0 && clock !== 1) return 28;
        const now = clock === 0 ? Date.now() : Math.floor(performance.now());
        new DataView(memory()).setBigUint64(at, BigInt(now) * 1_000_000n, true);
        return 0;
      },
      environ_sizes_get(count: number, size: number) {
        const view = new DataView(memory());
        view.setUint32(count, 0, true);
        view.setUint32(size, 0, true);
        return 0;
      },
      environ_get: () => 0,
      fd_write: () => 8,
      proc_exit: unused,
    },
  });
  return instance.exports;
}
