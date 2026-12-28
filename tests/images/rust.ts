import { commands } from '../src/commands.ts';

export default [
  // There is no shell in this image, so Docker's own time counts.
  commands('rust', {
    hello: ['/hello', 'a', 'b c'],
    everything: ['/everything'],
    compute: ['/compute'],
  }),
];
