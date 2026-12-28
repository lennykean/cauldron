import { play } from './play.ts';

const base = new URL('machine/', location.href).href;
Object.assign(globalThis, { play: (chosen: string) => play({ folder: 'cauldron', base }, chosen) });
