/** Are all of these texts in there? The grep of small images takes seconds for this in a program. */
export async function hasAll(bytes: ReadableStream<Uint8Array>, texts: string[]): Promise<boolean> {
  // One character for each byte, so that nothing in a program is an error.
  const read = (part: Uint8Array) => new TextDecoder('latin1').decode(part);
  const missing = new Set(texts.map((text) => read(new TextEncoder().encode(text))));
  const overlap = Math.max(...[...missing].map(({ length }) => length)) - 1;
  let end = '';
  for await (const part of bytes) {
    const now = end + read(part);
    for (const text of missing) if (now.includes(text)) missing.delete(text);
    if (!missing.size) return true;
    end = now.slice(-overlap);
  }
  return false;
}
