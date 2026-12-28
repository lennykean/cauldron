// `diagnostics_channel`. Nobody listens.

const silent = { hasSubscribers: false, publish() {}, subscribe() {}, unsubscribe: () => false };
export const channel = (name: string) => ({ ...silent, name });
export const tracingChannel = () => ({ start: silent, end: silent, asyncStart: silent, asyncEnd: silent, error: silent, hasSubscribers: false });
export const hasSubscribers = () => false;
export const subscribe = (): void => {};
export const unsubscribe = () => false;
export default { channel, tracingChannel, hasSubscribers, subscribe, unsubscribe };
