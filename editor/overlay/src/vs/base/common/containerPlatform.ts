// Files and programs are in Linux containers, whatever PC the browser runs on. Everything that works with their
// paths imports this module instead of platform.ts: see `containerFiles` in scripts/patch.mjs. Keys, menus and
// fonts follow the PC.

import { OperatingSystem, Platform } from './platform.js';

export * from './platform.js';
export const isWindows = false;
export const isMacintosh = false;
export const isLinux = true;
export const platform = Platform.Linux;
export const OS = OperatingSystem.Linux;
