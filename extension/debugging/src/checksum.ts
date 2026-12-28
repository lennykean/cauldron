/** Tells one version of a file from another. `crypto.subtle` is not there: the page of the extensions is not a secure one for the browser. */
export function checksum(data: Uint8Array): string {
  let sum = 0x811c9dc5;
  for (const byte of data) sum = Math.imul(sum ^ byte, 0x01000193);
  return (sum >>> 0).toString(16);
}
