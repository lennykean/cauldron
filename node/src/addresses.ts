// Addresses of the internet as text and bytes, like `inet_pton` and `inet_ntop`.

export function parseIPv4(text: string): Uint8Array | undefined {
  const parts = text.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) return undefined;
  return Uint8Array.from(parts, Number);
}

export const formatIPv4 = (bytes: Uint8Array): string => bytes.join('.');

export function parseIPv6(text: string): Uint8Array | undefined {
  let whole = text;
  // The last 32 bits can be an address of the old kind.
  const old = /^(.*:)([\d.]+)$/.exec(text);
  if (old?.[2]!.includes('.')) {
    const parsed = parseIPv4(old[2]!);
    if (!parsed) return undefined;
    const word = (index: number) => ((parsed[index]! << 8) | parsed[index + 1]!).toString(16);
    whole = `${old[1]}${word(0)}:${word(2)}`;
  }
  const halves = whole.split('::');
  if (halves.length > 2) return undefined;
  const [head, tail] = halves.map((half) => (half ? half.split(':') : []));
  const known = head!.length + (tail?.length ?? 0);
  if (tail ? known > 7 : known !== 8) return undefined;
  const words = [...head!, ...Array<string>(8 - known).fill('0'), ...(tail ?? [])];
  if (words.some((word) => !/^[\da-f]{1,4}$/i.test(word))) return undefined;
  return Uint8Array.from(words.flatMap((word) => {
    const value = Number.parseInt(word, 16);
    return [value >> 8, value & 0xff];
  }));
}

export function formatIPv6(bytes: Uint8Array): string {
  const words = Array.from({ length: 8 }, (_, index) => (bytes[2 * index]! << 8) | bytes[2 * index + 1]!);
  if (words.slice(0, 5).every((word) => !word) && words[5] === 0xffff) return `::ffff:${formatIPv4(bytes.slice(12))}`;
  // The longest row of zeros gets shorter, if it has more than one.
  let best = { start: -1, length: 1 };
  for (let start = 0; start < 8; start++) {
    let length = 0;
    while (start + length < 8 && !words[start + length]) length++;
    if (length > best.length) best = { start, length };
  }
  // An address of the old kind behind zeros only.
  if (best.start === 0 && best.length === 6) return `::${formatIPv4(bytes.slice(12))}`;
  const text = words.map((word) => word.toString(16));
  if (best.start < 0) return text.join(':');
  return `${text.slice(0, best.start).join(':')}::${text.slice(best.start + best.length).join(':')}`;
}
