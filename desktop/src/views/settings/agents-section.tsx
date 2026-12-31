import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useHost } from '../../host/host.ts';
import { createSnapshotSyncState, resolveSnapshotSync } from '../../model/agent-snapshot.ts';
import {
  beginCommandFormSubmit,
  canSwitchCommandForm,
  commandFields,
  commandRows,
  editCommandFormCommand,
  editCommandFormName,
  finishCommandFormSubmit,
  openCommandForm,
  removeCommand,
  SAVE_FAILED_MESSAGE,
  type CommandFormDraft,
  type CommandRow,
} from '../../model/command-form.ts';
import { shouldRestoreFocusAfterFormClose } from '../../model/settings-state.ts';
import { Icon } from '../../ui/icon.tsx';
import type { AgentPreferencesAnswer, AgentPreferencesMutationData } from '../../protocol.ts';
import { CommandForm } from './command-form.tsx';
import { HarnessRow } from './harness-row.tsx';
import styles from './settings.module.css';

const MCP_HELP = 'https://github.com/lennykean/cauldron/blob/main/docs/automation/agents.md#cauldron-mcp';

export interface AgentItem {
  key: string;
  name: string;
  row?: CommandRow;
  draft?: CommandFormDraft;
}

function rowKey(id: string, preset = false) {
  return `${preset ? 'harness' : 'cmd'}:${id}`;
}

export function matchesAgent({ name, row, draft }: AgentItem, terms: string[]) {
  const fields = ['Agents', name];
  if (row?.removed) fields.push('Removed Restore');
  if (!row?.removed || draft) {
    fields.push('Install Command Install arguments Start Command Start arguments Save Cancel');
    if (!row?.preset) fields.push('Name Optional');
    if (row) fields.push('Enabled Remove');
    if (row?.enabled && row.connectMcp !== undefined) fields.push('Use Cauldron MCP');
    if (row?.connectMcp !== undefined) fields.push('MCP Install Command');
    if (draft) fields.push(draft.name, draft.submitting ? 'Saving' : 'Unsaved changes');
    for (const field of commandFields) fields.push(draft?.[field] ?? row?.[field] ?? '');
  }
  const index = fields.join(' ').toLowerCase();
  return terms.every(term => index.includes(term));
}

// The tab owns the drafts. Switching the detail pane must not unmount an in-flight save.
export function useAgents(snapshot: AgentPreferencesAnswer | undefined, requestReread: () => void) {
  const host = useHost();
  const [rows, setRows] = useState<CommandRow[]>([]);
  const [actionError, setActionError] = useState<string>();
  const [pending, setPending] = useState(false);
  const [drafts, setDrafts] = useState(new Map<string, CommandFormDraft>());
  const draftsRef = useRef(drafts);
  const sessionSeq = useRef(0);
  const snapshotSyncRef = useRef(createSnapshotSyncState());
  const rowsRef = useRef(rows);

  const syncAgentSnapshot = useCallback(
    (answer: AgentPreferencesAnswer) => {
      const { version, seq, epoch } = answer;
      const resolved = resolveSnapshotSync(snapshotSyncRef.current, { version, seq, epoch });
      snapshotSyncRef.current = resolved.nextState;
      if (resolved.decision === 'ignore') return;
      if (resolved.decision === 'reread') {
        requestReread();
        return;
      }
      rowsRef.current = commandRows(answer.preferences, answer.adapters);
      setRows(rowsRef.current);
    },
    [requestReread],
  );

  useEffect(() => {
    if (snapshot) syncAgentSnapshot(snapshot);
  }, [snapshot, syncAgentSnapshot]);

  const mutateAgent = async (mutation: AgentPreferencesMutationData) => {
    const answer = await host.ask('updateAgentPreferences', mutation).catch(() => undefined);
    if (answer) syncAgentSnapshot(answer);
    return answer;
  };

  const changeAgent = async (name: string, mutation: AgentPreferencesMutationData) => {
    setPending(true);
    const answer = await mutateAgent(mutation);
    setPending(false);
    setActionError(answer?.ok ? undefined : `${name} — ${answer?.error || SAVE_FAILED_MESSAGE}`);
  };

  const setDraft = (key: string, draft?: CommandFormDraft) => {
    const next = new Map(draftsRef.current);
    if (draft && (draft.error || (draft.mode === 'add' && draft.id) || !canSwitchCommandForm(draft, rowsRef.current))) {
      next.set(key, draft);
    } else {
      next.delete(key);
    }
    draftsRef.current = next;
    setDrafts(next);
  };

  const edit = (key: string, form: CommandFormDraft) =>
    draftsRef.current.get(key) ?? { ...form, sessionId: ++sessionSeq.current };

  const save = async (key: string, form: CommandFormDraft) => {
    const started = beginCommandFormSubmit(edit(key, form), rowsRef.current);
    if (!started.ok) {
      if (started.reason === 'invalid') setDraft(key, started.form);
      return;
    }
    setDraft(key, started.form);
    const result = await mutateAgent(started.mutation);
    const current = draftsRef.current.get(key);
    const finished = finishCommandFormSubmit(current, started.sessionId, started.draftSeq, result, rowsRef.current);
    if (current?.sessionId !== started.sessionId) return;
    setDraft(key, finished.form);
    if (finished.closed && result?.ok) {
      return key === 'add' ? rowKey(result.savedCommandId!) : key;
    }
  };

  const items: AgentItem[] = [];
  const add = drafts.get('add');
  for (const row of rows) {
    // Typing during Add keeps the new ID on that draft until the next Save or Cancel.
    if (!row.preset && row.id === add?.id) continue;
    const key = rowKey(row.id, row.preset);
    items.push({ key, name: row.name || row.command, row, draft: drafts.get(key) });
  }
  // An external removal must leave the draft reachable, including its save error.
  for (const [key, draft] of drafts) {
    if (key !== 'add' && !items.some(item => item.key === key)) {
      items.push({ key, name: draft.name || draft.command || draft.id!, draft });
    }
  }
  items.push({ key: 'add', name: 'Add Agent', draft: add });
  return { items, actionError, pending, changeAgent, edit, setDraft, save };
}

interface AgentsSectionProps {
  agents: ReturnType<typeof useAgents>;
  item: AgentItem;
  onClose(key: string, restoreFocus: boolean): void;
}

export function AgentsSection({ agents, item, onClose }: AgentsSectionProps) {
  const { key, name, row, draft } = item;
  const adding = key === 'add';
  const formContainerRef = useRef<HTMLDivElement>(null);
  const form = draft ?? openCommandForm(0, adding ? 'add' : row?.preset ? 'preset' : 'edit', row);

  const close = (target: string) => {
    // A late response may belong to a pane no longer on screen.
    if (!formContainerRef.current) return;
    const active = document.activeElement;
    onClose(target, document.hasFocus() && shouldRestoreFocusAfterFormClose({
      focusWasInForm: Boolean(active && formContainerRef.current.contains(active)),
      activeElementIsBody: !active || active === document.body || active === document.documentElement,
    }));
  };

  const submit = async () => {
    const target = await agents.save(key, form);
    if (target) close(target);
  };

  const cancel = () => {
    agents.setDraft(key);
    close(adding && form.id ? rowKey(form.id) : key);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (draft || adding) void submit();
    } else if (event.key === 'Escape' && (draft || adding)) {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
  };

  return (
    <section aria-labelledby="agent-name">
      <div className={styles.title}>
        <h2 id="agent-name">{name}</h2>
        {draft && <span role="status" className={styles.status}>
          {draft.submitting ? 'Saving…' : 'Unsaved changes'}
        </span>}
      </div>
      {row && !(row.removed && draft) && (
        <HarnessRow row={row} disabled={agents.pending} onChange={mutation => agents.changeAgent(name, mutation)} />
      )}
      {(!row?.removed || draft) && (
        <div ref={formContainerRef}>
          <CommandForm
            form={form}
            editing={!!draft || adding}
            mcp={row?.connectMcp === undefined ? undefined : { checkbox: row.enabled && (
              <div className={styles.withHelp}>
              <label className={styles.check}>
                <input
                  type="checkbox"
                  checked={row.connectMcp}
                  disabled={agents.pending}
                  onChange={event => void agents.changeAgent(name, {
                    kind: 'setHarness', id: row.id, patch: { connectMcp: event.target.checked },
                  })}
                />
                Use Cauldron MCP
              </label>
              <a className={styles.help} href={MCP_HELP} target="_blank" rel="noreferrer" title="About Cauldron MCP" aria-label="About Cauldron MCP">
                <Icon name="question" />
              </a>
              </div>
            ) }}
            onChangeName={value => agents.setDraft(key, editCommandFormName(agents.edit(key, form), value))}
            onChangeCommand={(field, value) =>
              agents.setDraft(key, editCommandFormCommand(agents.edit(key, form), value, field))}
            onKeyDown={onKeyDown}
            onSubmit={submit}
            onCancel={cancel}
            onRemove={row && !agents.pending && !draft ? () => agents.changeAgent(name, removeCommand(row)) : undefined}
          />
        </div>
      )}
    </section>
  );
}
