export const isSha256 = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

/** SHA-256 hex digest of bytes (copies SharedArrayBuffer views into an ArrayBuffer first). */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const bytes: Uint8Array<ArrayBuffer> = data.buffer instanceof ArrayBuffer
    ? (data as Uint8Array<ArrayBuffer>)
    : data.slice();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < digest.length; i++) hex += digest[i]!.toString(16).padStart(2, '0');
  return hex;
}
