// The names of the shared code, for tests in Node. vite.config.ts and tsconfig.json have the same ones.

import { registerHooks } from 'node:module';

const names: Record<string, string> = {
  '@cauldron/api-client': '../../extension/api-client/src/index.ts',
  '@cauldron/shared': '../../extension/shared/src/index.ts',
};

registerHooks({
  resolve: (specifier, context, next) => (names[specifier] ? { url: new URL(names[specifier], import.meta.url).href, shortCircuit: true } : next(specifier, context)),
});
