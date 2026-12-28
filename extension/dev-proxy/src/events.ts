import { textLines, type DockerEvent } from '@cauldron/api-client';
import { hasLabel } from './label.ts';

/** What the event filter asks the rest of the proxy. */
export interface Visibility {
  /** The ids of all containers and networks, and the names of all volumes, that have the label now. */
  current(): Promise<Record<'container' | 'network' | 'volume', string[]>>;
  hasLabel(type: 'network' | 'volume', id: string): Promise<boolean>;
}

/**
 * Passes on the events of containers, networks and volumes that have the label, and of images.
 *
 * Only the events of containers carry labels. For networks and volumes this keeps a list, so
 * that it still knows them when they are gone. `actions` is Docker's `event` filter.
 */
export async function visibleEvents(body: ReadableStream<Uint8Array>, actions: string[] | undefined, visibility: Visibility): Promise<ReadableStream<Uint8Array>> {
  const known = new Set<string>();
  for (const [type, ids] of Object.entries(await visibility.current())) for (const id of ids) known.add(`${type} ${id}`);

  async function isVisible({ Type, Action, Actor: { ID, Attributes } }: DockerEvent): Promise<boolean> {
    const key = `${Type} ${ID}`;
    switch (Type) {
      case 'image':
        return true;
      case 'container':
        if (!hasLabel({ Labels: Attributes })) return false;
        known.add(key);
        return true;
      case 'network':
      case 'volume':
        if (Action !== 'destroy') {
          if (await visibility.hasLabel(Type, ID)) known.add(key);
          else known.delete(key);
        }
        // For example when a container connects to a network. Then both need the label.
        return known.has(key) && (!Attributes.container || known.has(`container ${Attributes.container}`));
      default:
        return false;
    }
  }

  const encoder = new TextEncoder();
  return textLines(body).pipeThrough(
    new TransformStream<string, Uint8Array>({
      async transform(line, controller) {
        const event: DockerEvent = JSON.parse(line);
        // Passes on the original line, because JavaScript would round the times in it.
        if ((await isVisible(event)) && isWanted(event, actions)) controller.enqueue(encoder.encode(`${line}\n`));
      },
    }),
  );
}

/** `exec_start` also stands for `exec_start: sh`. */
function isWanted({ Action }: DockerEvent, actions: string[] | undefined): boolean {
  return !actions || actions.some((action) => Action === action || Action.startsWith(`${action}:`));
}
