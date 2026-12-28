// The way of a Compose file through this view: from wherever somebody has it, to a page that shows what it starts, and
// then to a row in the list.

import type { EnvironmentEvent } from '@cauldron/api-client';
import { messageOf, type Wish } from '@cauldron/shared';
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { useHost } from '../../host/host.ts';
import { computer } from '../../model/computer.ts';
import { useEngine, useProjects } from '../../model/engine.ts';
import { archiveOf } from '../../model/folder/archive.ts';
import { askForFile } from '../../model/folder/choose.ts';
import type { Contents, Item } from '../../model/folder/folder.ts';
import { shortened } from '../../model/folder/left.ts';
import { placeOf } from '../../model/project-page.ts';
import { COMPOSE, placeOfFile, textItem, type Stack } from '../../model/stack.ts';
import type { StackOrder, StackPage } from '../run/stack-page.tsx';
import type { Create } from './use-beginning.ts';

export interface StackWays {
  /** What the page needs, while there is one. */
  shown: Omit<ComponentProps<typeof StackPage>, 'around'> | undefined;
  choose(): void;
  /** Without a text, there is a field for it. */
  paste(text: string): void;
  onFile(file: File): void;
  onRun(contents: Contents, readAgain: () => Promise<boolean>): void;
  /** Cauldron gets the files, and runs nothing yet. */
  openRepository(wish: Extract<Wish, { does: 'look' }>): Promise<void>;
}

/** `unfold` shows the containers of a project in the list. */
export function useStack(create: Create, unfold: (project: string, isOpen: boolean) => void): StackWays {
  const host = useHost();
  const { cauldron } = useEngine();
  const projects = useProjects()?.projects;
  const [stack, setStack] = useState<Stack>();
  /** Whoever goes back to look at something finds the text again. */
  const lastPasted = useRef<Stack>(undefined);
  if (stack?.isPasted) lastPasted.current = stack;
  const isShown = stack !== undefined;
  const wasShown = useRef(false);
  useEffect(() => {
    if (!isShown && wasShown.current) host.title('Containers');
    wasShown.current = isShown;
  }, [host, isShown]);

  const environment = projects?.find(({ name }) => name === stack?.project)?.environment;

  const say = useCallback((text: string, kind: 'info' | 'error' = 'info') => host.do({ action: 'notify', kind, text }), [host]);
  const onFile = useCallback(
    async (file: File) => {
      const text = file.size < 1024 * 1024 ? await file.text() : '';
      const place = placeOfFile(file.name, text);
      if (!place) return say(`${file.name} is not a Compose file: it has no “services:”.`);
      setStack({ from: `${file.name} from this ${computer}`, given: place, items: [textItem(place, text)] });
    },
    [say],
  );

  const putFiles = async (items: Item[]) => {
    if (items.length > 0 && environment?.volume) await cauldron.files.unpack({ volume: environment.volume }, environment.volumePath, archiveOf(items));
  };
  /** Somebody can give the missing files there. */
  const backTo = (stack: Stack) => async () => {
    setStack(stack);
    return true;
  };
  const run = async (stack: Stack, { name, items, containers, take, mark, madeUp }: StackOrder) => {
    setStack(undefined);
    lastPasted.current = undefined;
    if (stack.project === undefined) {
      const project = await create({ name, from: { folder: stack.given, ...(mark && { mark }), ...(stack.left?.length && { left: stack.left }) }, runsOnly: true }, { items, readAgain: stack.readAgain ?? backTo(stack), containers, take, madeUp });
      if (project) unfold(project, true);
      return;
    }
    try {
      await putFiles(items);
      if (name !== stack.project) await ended(await cauldron.environments.rename(stack.project, name));
      unfold(name, true);
      // Its row says how far it is, and also if something goes wrong.
      await cauldron.environments.open(name, { containers, take, madeUp }).then((events) => events.cancel());
    } catch (error) {
      say(`Cannot run ${name}: ${messageOf(error)}`, 'error');
    }
  };
  /** Nobody has asked for the files of a repository that does not run. */
  const leave = () => {
    setStack(undefined);
    if (stack?.project) void cauldron.environments.rm(stack.project, { volumes: true }).then((events) => events.cancel(), (error) => say(messageOf(error), 'error'));
  };

  const ways = useMemo<Omit<StackWays, 'shown'>>(
    () => ({
      choose: () => void askForFile('.yaml,.yml,.cauldron').then((file) => file && onFile(file)),
      paste: (text) => setStack((!text && lastPasted.current) || { from: 'pasted text', given: COMPOSE, items: text ? [textItem(COMPOSE, text)] : [], isPasted: true }),
      onFile: (file) => void onFile(file),
      onRun: ({ name, items, left }, readAgain) => setStack({ from: `folder ${name}`, given: name, left: shortened(left), items, readAgain }),
      async openRepository({ from, configuration }) {
        const project = await create({ from, configuration, runsOnly: true, filesOnly: true });
        if (project) setStack({ project, given: project, items: [], from: `${configuration ?? 'the files'} in ${'git' in from ? placeOf(from.git) : 'the project'}` });
      },
    }),
    [create, onFile],
  );
  return {
    ...ways,
    shown: stack && { stack, onChange: setStack, onFiles: putFiles, onRun: (order) => void run(stack, order), onLeave: leave },
  };
}

/** Waits for the end of an operation, and fails with it. */
async function ended(events: ReadableStream<EnvironmentEvent>): Promise<void> {
  for await (const event of events) if (event.type === 'end' && event.code !== 0) throw new Error(event.error ?? `The command ended with code ${event.code}`);
}
