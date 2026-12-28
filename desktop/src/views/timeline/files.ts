// A moment as a file. It can be as large as all memory of the machine, so it goes through in pieces.

/** A file that somebody wants to open. */
export interface Opening {
  file: File;
  /** Once they have said that they trust it: how much of it the machine has, and how to stop. */
  under?: { read: number; stop(): void };
}

/** The browser writes large blobs to the disk. `onProgress` gets the bytes so far. */
export async function saveAsFile(data: ReadableStream<Uint8Array>, name: string, onProgress: (bytes: number) => void): Promise<void> {
  const blob = await new Response(counted(data, onProgress) as ReadableStream<Uint8Array<ArrayBuffer>>).blob();
  const address = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = address;
  // What no file system accepts in a name.
  link.download = name.replace(/[/\\:*?"<>|]+/g, '-');
  link.click();
  setTimeout(() => URL.revokeObjectURL(address), 60_000);
}

export function counted(data: ReadableStream<Uint8Array>, onProgress: (bytes: number) => void): ReadableStream<Uint8Array> {
  let [bytes, told] = [0, 0];
  return data.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        controller.enqueue(chunk);
        if (performance.now() - told < 100) return;
        told = performance.now();
        onProgress(bytes);
      },
    }),
  );
}
