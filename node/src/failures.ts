// Errors of the system, as Node's JavaScript expects them from the C++ side.

import { description } from './environment.ts';
import { Decoder } from './natives.ts';

const errors = new Map(description.errors.map(([number, name, text]) => [number as number, [name as string, text as string] as const]));

export const errorName = (number: number): string => errors.get(number)?.[0] ?? `Unknown system error ${number}`;
export const errorText = (number: number): string => errors.get(number)?.[1] ?? `Unknown system error ${number}`;

/** Gives an error of the system a text that says more about this place. */
export const explain = (number: number, text: string): void => void errors.set(number, [errorName(number), text]);

const decoder = new Decoder();
const asText = (path: string | Uint8Array): string => (typeof path === 'string' ? path : decoder.decode(path));

/** `UVException`: an error with the number, the name, the call, and the paths that belong to it. */
export function systemError(
  number: number, syscall: string, path?: string | Uint8Array, dest?: string | Uint8Array, text = errorText(number),
): Error {
  const code = errorName(number);
  let message = `${code}: ${text}, ${syscall}`;
  if (path !== undefined) message += ` '${asText(path)}'`;
  if (dest !== undefined) message += ` -> '${asText(dest)}'`;
  const error = new Error(message) as Error & Record<string, unknown>;
  error.errno = number;
  error.code = code;
  error.syscall = syscall;
  if (path !== undefined) error.path = asText(path);
  if (dest !== undefined) error.dest = asText(dest);
  return error;
}

/** An error with a code, as `THROW_ERR_...` makes it. */
export function codedError(Type: ErrorConstructor | typeof TypeError, code: string, message: string): Error {
  const error = new Type(message) as Error & { code: string };
  error.code = code;
  return error;
}
