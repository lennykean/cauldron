import { useMemo } from 'react';
import { useHost } from '../../host/host.ts';
import { useProjects } from '../../model/engine.ts';
import { bytes } from '../../model/format.ts';
import { sortKept } from '../../model/space.ts';
import { Button } from '../../ui/button.tsx';
import { useKept } from './use-kept.ts';

/** `3.6 GB`, for a project or a container without one. `of` is its row on the page Space, and `find` shows it there. */
export function Keeps({ of, find }: { of: string; find: string }) {
  const host = useHost();
  const { counted } = useKept();
  const projects = useProjects();
  const row = useMemo(() => counted && projects && sortKept({ kept: counted.kept, ...projects }).used.find(({ id }) => id === of), [counted, projects, of]);
  if (!row || row.size === 0) return null;
  return (
    <span>
      <Button link tip="Disk space, shown in Space" onClick={() => host.do({ action: 'open', view: 'space', params: { find } })}>
        {bytes(row.size)}
      </Button>
    </span>
  );
}
