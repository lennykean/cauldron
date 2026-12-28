import { useState } from 'react';
import { useHost } from '../../host/host.ts';

/** What somebody has read and closed. They do not need to hear it again, also not after a reload. */
export interface Known {
  has(news: string): boolean;
  add(news: string): void;
}

export function useKnown(state: unknown): Known {
  const host = useHost();
  const [all, setAll] = useState<readonly string[]>(() => (Array.isArray(state) ? state : []));
  return {
    has: (news) => all.includes(news),
    add(news) {
      const now = [...all, news];
      setAll(now);
      host.remember(now);
    },
  };
}
