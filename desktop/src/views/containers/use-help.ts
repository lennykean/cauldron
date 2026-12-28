// What helps a project that cannot go on, wherever it is shown.

import { messageOf, startContainer } from '@cauldron/shared';
import { useMemo } from 'react';
import { useHost } from '../../host/host.ts';
import { useEngine } from '../../model/engine.ts';
import type { Item, Project } from '../../model/items.ts';
import type { LinePlace } from '../../model/places.ts';
import { pathIn } from '../../model/project-page.ts';

export interface Help {
  /** Opens a file of the project. The path begins in its folder, or is one in the container to work in. */
  openFile(place: LinePlace): void;
  /** Goes on where it has stopped, for example with a login. The page hears about it as about everything else. */
  goOn(login?: { username: string; password: string }): void;
  /** Starts a container again that has ended. Whatever has waited for it goes on, too. */
  startAgain(item: Item): void;
  /** Compares everything that runs with what the files say now. */
  apply(): void;
}

export function useHelp({ name, environment }: Project): Help {
  const host = useHost();
  const { cauldron, docker } = useEngine();
  return useMemo(() => {
    const failed = (error: unknown) => host.do({ action: 'notify', kind: 'error', text: `Cannot start ${name}: ${messageOf(error)}` });
    const goOn: Help['goOn'] = (login) => {
      cauldron.environments.open(name, login && { login }).then((events) => events.cancel(), failed);
    };
    return {
      openFile({ path, ...place }) {
        if (!environment) return;
        const { volume, container, folder } = environment;
        const inside = path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path.replace(/^\.\//, '');
        if (volume) host.do({ action: 'files', volume, path: pathIn(environment, inside), ...place });
        else if (container) host.do({ action: 'files', container, path: `${folder}/${inside}`, ...place });
      },
      goOn,
      apply: () => void cauldron.environments.rebuild(name).then((events) => events.cancel(), failed),
      startAgain({ container }) {
        if (environment) goOn();
        else if (container) startContainer({ docker, cauldron }, container).catch(failed);
      },
    };
  }, [host, cauldron, docker, name, environment]);
}
