// What people call the things in front of them.

interface Brands {
  userAgentData?: { brands: { brand: string }[]; platform: string };
}

const { userAgentData, platform = '' }: Brands & Partial<Navigator> = globalThis.navigator ?? {};

/** `this Mac` is never a server somewhere. */
export const computer: 'Mac' | 'PC' = /^mac/i.test(userAgentData?.platform ?? platform) ? 'Mac' : 'PC';

const NAMES: Record<string, string> = { Brave: 'Brave', 'Microsoft Edge': 'Edge', Opera: 'Opera', 'Google Chrome': 'Chrome' };

/** At the beginning of a sentence. */
export const browser: string = userAgentData?.brands.flatMap(({ brand }) => NAMES[brand] ?? [])[0] ?? 'The browser';
