/** The same object, except for `changes`. What is not in there comes from the original, also if it changes later. */
export function change<T extends object>(original: T, changes: Partial<T>): T {
  const changed = {};
  for (const name of Object.getOwnPropertyNames(original) as (keyof T & string)[]) {
    Object.defineProperty(changed, name, { enumerable: true, get: () => (name in changes ? changes : original)[name] });
  }
  return changed as T;
}
