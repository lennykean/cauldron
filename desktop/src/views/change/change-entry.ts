// The way to the page that changes a container, in the menu of its row and of its own page.

import type { ContainerDetails, ContainerSummary } from '@cauldron/api-client';
import type { Host } from '../../host/host.ts';
import { isChangeable, whyNotChange } from '../../model/changing.ts';
import type { MenuEntry } from '../../ui/menu.tsx';

export function changeEntry(container: ContainerSummary, details: ContainerDetails | undefined, host: Host): MenuEntry[] {
  if (!isChangeable(container)) return [];
  return [{ label: 'Variables and Ports…', icon: 'settings', disabled: whyNotChange(container, details), run: () => host.do({ action: 'open', view: 'change', params: { container: container.Id } }) }];
}
