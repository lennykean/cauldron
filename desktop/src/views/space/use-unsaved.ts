import { useEffect, useState } from 'react';
import { askGitIn } from '../../model/ask-git.ts';
import { ASK_GIT_SPACE } from '../../model/changed-here.ts';
import { useEngine, useProjects } from '../../model/engine.ts';
import { wordsFor } from '../../model/unsaved.ts';

/** With its files, everything goes that is not pushed. */
export interface Unsaved {
  volume: string;
  text: string;
}

/** What would be lost with the files of a project. Looks into its volume, so it also works when nothing runs. */
export function useUnsaved(name: string | undefined): Unsaved | undefined {
  const engine = useEngine();
  const environment = useProjects()?.projects.find((project) => project.name === name)?.environment;
  const { volume, volumePath } = environment ?? {};
  const [text, setText] = useState<string>();
  useEffect(() => {
    if (!volume || !environment?.git) return;
    const stopped = new AbortController();
    askGitIn(engine, volume, volumePath!, ASK_GIT_SPACE, stopped.signal).then((output) => setText(wordsFor(output))).catch(() => stopped.signal.aborted || setText('Git status unknown'));
    return () => stopped.abort();
  }, [engine, volume, volumePath]);
  // Nothing here would look as if nothing could be lost.
  return volume ? { volume, text: text ?? (environment?.git ? 'checking Git…' : '') } : undefined;
}
