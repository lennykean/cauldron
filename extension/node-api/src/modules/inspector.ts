// `inspector`. Code in the page cannot debug itself.

import { EventEmitter } from 'events';

export class Session extends EventEmitter {
  connect(): void {}
  disconnect(): void {}
  post(_method: string, ...rest: unknown[]): void {
    const callback = rest.pop();
    if (typeof callback === 'function') callback(new Error('There is no inspector'));
  }
}
export const url = (): undefined => undefined;
export const open = (): void => {};
export const close = (): void => {};
export default { Session, url, open, close };
