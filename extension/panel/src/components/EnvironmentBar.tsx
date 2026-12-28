import { useEffect, useState } from 'react';
import { browser } from 'wxt/browser';
import type { ToolbarState } from '../toolbar-state.ts';
import { PotGlyph } from './Icon.tsx';
import { findOpenTab, openTab } from '../open-tab.ts';

/** Observes real open editor.html tabs via Chrome runtime contexts without extra state tracking. */
function useEditorOpen(): boolean {
  const [editorOpen, setEditorOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const check = () => {
      void findOpenTab('editor.html')
        .then((open) => {
          if (!cancelled) setEditorOpen(Boolean(open));
        })
        .catch(() => { if (!cancelled) setEditorOpen(false); });
    };
    check();
    const onFocus = () => check();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') check();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    const tabs = browser.tabs;
    tabs?.onCreated?.addListener(check);
    tabs?.onRemoved?.addListener(check);
    tabs?.onUpdated?.addListener(check);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      tabs?.onCreated?.removeListener(check);
      tabs?.onRemoved?.removeListener(check);
      tabs?.onUpdated?.removeListener(check);
    };
  }, []);

  return editorOpen;
}

export function EnvironmentBar({
  suspended,
  glyph,
  label,
  canSuspend,
  onSuspend,
}: {
  suspended?: boolean;
  glyph: ToolbarState;
  label?: string;
  canSuspend?: boolean;
  onSuspend?: () => void;
}) {
  const editorOpen = useEditorOpen();
  const showSuspend = Boolean(onSuspend && (canSuspend || suspended));

  return (
    <header inert={suspended} className="env-bar" data-suspended={suspended ? 'true' : undefined}>
      <div className="env-status">
        <PotGlyph state={glyph} />
        {label && <span className="env-label">{label}</span>}
        {showSuspend && (
          <button
            type="button"
            className="button secondary env-action"
            disabled={suspended}
            onClick={onSuspend}
          >
            Suspend
          </button>
        )}
      </div>
      <button
        type="button"
        className={`button${editorOpen ? ' secondary' : ''} env-action`}
        disabled={suspended}
        onClick={() => void openTab('editor.html')}
      >
        Open Editor
      </button>
    </header>
  );
}
