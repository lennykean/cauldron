// Makes the ports of the stand-in's containers reachable, as Cauldron's page does it with the real
// machine: published ones, and those that programs open where somebody works.

import { Previews } from '../../../machine/src/previews.ts';
import { PreviewHost } from '../../../preview/host.ts';
import type { Outside } from '../simulation/outside.ts';

export function showPreviews(outside: Outside): void {
  const previews = new Previews({
    ports: () => outside.openPorts.numbers(),
    connect: (port) => outside.openPorts.connect(port),
  });
  const host = new PreviewHost({ connect: (channel, place) => previews.serve(channel, place) });
  outside.onPorts = (isMoved) => {
    if (isMoved) previews.portsChanged();
    for (const port of outside.openPorts.numbers()) void host.open(port);
  };
}
