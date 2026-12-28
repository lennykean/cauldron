// Values with bytes in them, as text.

export const pack = (value: unknown): string =>
  JSON.stringify(value, (_, value) => {
    if (value instanceof Uint8Array) return { $bytes: value.toBase64() };
    if (typeof value === 'bigint') return { $bigint: value.toString() };
    return value;
  });

export const unpack = (text: string): unknown =>
  JSON.parse(text, (_, value) => {
    if (typeof value?.$bytes === 'string') return Uint8Array.fromBase64(value.$bytes);
    if (typeof value?.$bigint === 'string') return BigInt(value.$bigint);
    return value;
  });
