import { partsOf } from './marks.ts';

const ELEMENTS = { code: 'code', name: 'strong' } as const;

/** An element with a text, in which code and names look like that. marks.ts has the signs for them. */
export function make<Name extends keyof HTMLElementTagNameMap>(name: Name, className: string, text = ''): HTMLElementTagNameMap[Name] {
  const element = document.createElement(name);
  element.className = className;
  for (const { kind, text: part } of partsOf(text)) {
    element.append(kind === 'text' ? part : Object.assign(document.createElement(ELEMENTS[kind]), { textContent: part }));
  }
  return element;
}
