/** 128 random bits as text. `crypto.randomUUID` is missing here, because extensions run in a sandbox. */
export const randomText = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
