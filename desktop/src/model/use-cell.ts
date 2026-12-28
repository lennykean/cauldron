import { useSyncExternalStore } from 'react';
import type { Cell } from './cell.ts';

export function useCell<T>(cell: Pick<Cell<T>, 'subscribe' | 'get'>): T {
  return useSyncExternalStore(cell.subscribe, cell.get);
}
