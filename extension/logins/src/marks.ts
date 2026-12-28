// Code and names in the texts of a dialog. The marks are characters that no keyboard has, and `clean` takes them out of
// everything that comes from a program or a project. So its words can never look like those of Cauldron.

const [CODE, CODE_END, NAME, NAME_END] = ['\uE000', '\uE001', '\uE002', '\uE003'] as const;
const PART = new RegExp(`(${CODE}[^${CODE_END}]*${CODE_END}|${NAME}[^${NAME_END}]*${NAME_END})`);
const MARKS = new RegExp(`[${CODE}-${NAME_END}]`, 'g');

/** Something that somebody could type. */
export const code = (text: string): string => `${CODE}${text}${CODE_END}`;
/** The name of something on another page. */
export const named = (text: string): string => `${NAME}${text}${NAME_END}`;

export interface Part {
  kind: 'text' | 'code' | 'name';
  text: string;
}

export const partsOf = (text: string): Part[] => text.split(PART).filter(Boolean).map((part) => {
  const kind = part.startsWith(CODE) ? 'code' : part.startsWith(NAME) ? 'name' : 'text';
  return { kind, text: kind === 'text' ? part : part.slice(1, -1) };
});

/** The words alone, for a place that shows neither code nor names. */
export const plain = (text: string): string => partsOf(text).map((part) => part.text).join('');

/** The same text without any marks, or the same object with such texts. */
export function clean<T>(value: T): T {
  if (typeof value === 'string') return value.replace(MARKS, '') as T;
  if (Array.isArray(value)) return value.map(clean) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clean(entry)])) as T;
  return value;
}
