// Dedicated Cauldron Settings editor tab.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { nameIn } from '../../../../extension/container-tools/src/readers.ts';
import { useHost } from '../../host/host.ts';
import { plural } from '../../model/format.ts';
import {
  resolveAgentPreferencesLoad,
  shouldFocusInitialSettingsControl,
  type SettingsLoadPhase,
} from '../../model/settings-state.ts';
import type { AgentPreferencesAnswer } from '../../protocol.ts';
import { IconButton } from '../../ui/button.tsx';
import { Icon } from '../../ui/icon.tsx';
import { AgentsSection, matchesAgent, useAgents } from './agents-section.tsx';
import { EnvironmentSection } from './environment-section.tsx';
import { VariablesSection } from './variables-section.tsx';
import { BindingsSection } from './bindings-section.tsx';
import { resourceForms, ResourcesSection } from './resources-section.tsx';
import { BridgeSection } from './bridge-section.tsx';
import { bindingPaths } from './home-data.ts';
import styles from './settings.module.css';

export function SettingsView({ shownAt }: { shownAt: number }) {
  const host = useHost();

  const [agentSnapshot, setAgentSnapshot] = useState<AgentPreferencesAnswer | undefined>();
  const [phase, setPhase] = useState<SettingsLoadPhase>('loading');
  const [loadError, setLoadError] = useState<string | undefined>();

  const firstControlRef = useRef<HTMLInputElement>(null);
  const hadReadySnapshotRef = useRef(false);
  const didAttemptInitialFocusRef = useRef(false);
  const userInteractedRef = useRef(false);
  const refreshSeqRef = useRef(0);

  useEffect(() => {
    host.title('Cauldron Settings');
  }, [host]);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const agentAnswer = await host.ask('agentPreferences', {}).catch(() => undefined);
    if (seq !== refreshSeqRef.current) return;
    const resolved = resolveAgentPreferencesLoad(agentAnswer, hadReadySnapshotRef.current);
    if (resolved.snapshot && !resolved.error) {
      setAgentSnapshot(resolved.snapshot);
    }
    if (resolved.phase === 'ready' && !resolved.error) {
      hadReadySnapshotRef.current = true;
    }
    setPhase(resolved.phase);
    setLoadError(resolved.error);
  }, [host]);

  useEffect(() => {
    void refresh();
  }, [refresh, shownAt]);

  useEffect(() => {
    const onFocus = () => {
      void refresh();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refresh]);

  useEffect(() => {
    if (phase !== 'ready') return;
    const active = document.activeElement;
    const hasNeutralDocumentFocus = !active || active === document.body || active === document.documentElement;
    if (
      shouldFocusInitialSettingsControl({
        phase,
        isInitialLoad: refreshSeqRef.current === 1,
        didAttemptInitialFocus: didAttemptInitialFocusRef.current,
        userInteracted: userInteractedRef.current,
        documentHasFocus: document.hasFocus(),
        hasNeutralDocumentFocus,
      })
    ) {
      firstControlRef.current?.focus();
    }
    didAttemptInitialFocusRef.current = true;
  }, [phase]);

  const noteUserInteraction = () => {
    userInteractedRef.current = true;
    didAttemptInitialFocusRef.current = true;
  };

  const agents = useAgents(agentSnapshot, refresh);
  const [resources] = useState(resourceForms);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<string>();
  const [selection, setSelection] = useState('Storage and startup');
  const navRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const beforeAdd = useRef('Storage and startup');
  const pendingFocus = useRef<'name' | 'add' | 'current' | undefined>(undefined);

  const query = search.trim().toLowerCase();
  const terms = query.split(/[\s/]+/);
  // A pasted action label can end in an ellipsis. Keep command searches literal.
  const labels = terms.map(term => term.length > 1 && term.endsWith('…') ? term.slice(0, -1) : term);
  const sections = destinations.filter(({ index }) => labels.every(term => index.includes(term)));
  // Editing a matching command must not remove the form from under the cursor.
  const items = phase === 'ready' ? agents.items.filter(item =>
    (item.key === editing && item.draft) || matchesAgent(item, terms)) : [];
  const resultCount = sections.length + items.length;
  const selectedItem = items.find(item => item.key === selection) ??
    items.find(item => item.name.toLowerCase() === query);
  const destination = sections.find(section => section.name === selection) ?? (selectedItem ? undefined : sections[0]);
  const Section = destination?.component;
  const item = selectedItem ?? (Section ? undefined : items.find(entry => !entry.row?.removed) ?? items[0]);
  const current = destination?.name ?? item?.key;

  const filter = (value: string) => {
    setEditing(undefined);
    setSearch(value);
  };

  const searchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && search) {
      event.preventDefault();
      event.stopPropagation();
      filter('');
    } else if (event.key === 'ArrowDown' || event.key === 'Enter') {
      event.preventDefault();
      navRef.current?.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus();
    }
  };

  useLayoutEffect(() => {
    const key = pendingFocus.current;
    if (!key) return;
    if (!document.hasFocus()) {
      pendingFocus.current = undefined;
      return;
    }
    // Save can add a result or replace the text that matched. Wait for the new
    // results before deciding whether to clear the filter for the saved row.
    if (key !== 'name' && query && current !== selection) {
      filter('');
      return;
    }
    pendingFocus.current = undefined;
    if (key === 'name') {
      detailRef.current?.querySelector<HTMLInputElement>('input[name="agent-name"]')?.focus();
      return;
    }
    const nav = navRef.current;
    const target = key === 'add' ? nav?.querySelector<HTMLButtonElement>('[data-key="add"]') : undefined;
    (target ?? nav?.querySelector<HTMLButtonElement>('[aria-current="true"]'))?.focus();
  });

  const selectAgent = (key: string) => {
    if (key === 'add') {
      if (current === 'add') detailRef.current?.querySelector<HTMLInputElement>('input[name="agent-name"]')?.focus();
      else {
        beforeAdd.current = current ?? 'Storage and startup';
        pendingFocus.current = 'name';
      }
    }
    setSelection(key);
  };

  const closeForm = (key: string, restoreFocus: boolean) => {
    if (restoreFocus) pendingFocus.current = key === 'add' ? 'add' : 'current';
    setEditing(undefined);
    setSelection(key === 'add' ? beforeAdd.current : key);
  };

  return (
    <div
      className={styles.page}
      onPointerDownCapture={noteUserInteraction}
      onKeyDownCapture={noteUserInteraction}
      onFocusCapture={noteUserInteraction}
    >
      <div className={styles.sections}>
        <div className={styles.search}>
          <input
            ref={firstControlRef}
            type="search"
            aria-label="Search settings"
            placeholder="Search settings"
            spellCheck={false}
            autoComplete="off"
            value={search}
            onChange={event => filter(event.target.value)}
            onKeyDown={searchKey}
          />
          {query && resultCount > 0 && <span role="status">{plural(resultCount, 'result')}</span>}
          {search && <IconButton icon="clear" label="Clear search" onClick={() => {
            filter('');
            firstControlRef.current?.focus();
          }} />}
        </div>
        {loadError && <span role="alert" className={styles.error}>{loadError}</span>}
        {agents.actionError && <span role="alert" className={styles.error}>{agents.actionError}</span>}
        {agents.items.map(entry => entry.key !== current && entry.draft?.error && (
          <span key={entry.key} role="alert" className={styles.error}>{entry.name} — {entry.draft.error}</span>
        ))}
        <div className={styles.section}>
          <nav ref={navRef} aria-label="Settings" className={styles.rail} onKeyDown={moveFocus}>
            {sections.map(({ name }) => (
              <button
                type="button"
                key={name}
                className={styles.destination}
                aria-current={current === name || undefined}
                onClick={() => setSelection(name)}
              >
                {name}
              </button>
            ))}
            {(items.length > 0 || !query) && (
              <>
                <h2 id="settings-heading-agents" className={styles.heading}>Agents</h2>
                <div className={styles.tree} aria-busy={phase === 'loading' || undefined}>
                  {items.map(entry => (
                    <button
                      type="button"
                      key={entry.key}
                      data-key={entry.key}
                      className={entry.key === 'add' ? styles.addButton : undefined}
                      aria-current={current === entry.key || undefined}
                      aria-label={entry.name}
                      aria-description={entry.draft ? 'Unsaved changes' : entry.row?.removed ? 'Removed' : undefined}
                      title={entry.row?.command || entry.name}
                      onClick={() => selectAgent(entry.key)}
                    >
                      {entry.key === 'add' && <Icon name="plus" />}
                      <span className={styles.name}>{entry.name}</span>
                      {entry.draft && <span className={styles.dirty} aria-hidden />}
                      {entry.row?.removed && <span className={styles.status}>Removed</span>}
                    </button>
                  ))}
                </div>
              </>
            )}
          </nav>
          <div key={current} ref={detailRef} className={styles.detail} onChangeCapture={() => setEditing(item?.key)}>
            {Section ? <Section resources={resources} /> : item ? (
              <AgentsSection key={item.key} item={item} agents={agents} onClose={closeForm} />
            ) : phase === 'ready' && <span role="status">No results</span>}
          </div>
        </div>
      </div>
    </div>
  );
}

// Index the controls without opening every section or reading variable values.
const access = 'Global defaults clear all environments environment requests access read write give revoke ask first unlock refresh';
const destinations = [
  {
    name: 'Storage and startup', component: EnvironmentSection,
    keywords: 'Manage storage space save everything backup and restore automatic checkpoints interval minutes suspend resume on startup ' +
      'browser extensions not detected download zip install sideload Chrome Brave developer mode load unpacked',
  },
  {
    name: 'Variables', component: VariablesSection,
    keywords: `${access} environment variables env add edit remove duplicate name hidden value secrets`,
  },
  {
    name: 'Bind mounts', component: BindingsSection,
    keywords: `${access} Cauldron Home dotfiles files folders bindings add path create remove link missing ` +
      bindingPaths([]).map(nameIn).join(' '),
  },
  {
    name: 'Resources', component: ResourcesSection,
    keywords: 'Global limits CPU and memory (MiB) Disk size (GB) Apply machine limits ' +
      'CPUs cores processors RAM storage space usage quota MB',
  },
  {
    name: 'Bridge', component: BridgeSection,
    keywords: 'Network connection connect automatically page server custom address retry set up open command token ' +
      'Install Bridge installer download platform macOS Windows Linux ARM64 x64 path ' +
      'WebSocket URL local inbound published ports forward forwarding remove localhost containers TCP UDP ' +
      'outbound access pending requests allow private IPv4 IP server option',
  },
].map(section => ({ ...section, index: `${section.name} ${section.keywords}`.toLowerCase() }));

function moveFocus(event: KeyboardEvent<HTMLElement>) {
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')];
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  const next = event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1
    : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : undefined;
  if (next === undefined) return;
  event.preventDefault();
  buttons[next]?.focus();
}
