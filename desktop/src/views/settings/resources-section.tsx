import { isUnsupported, type MachineLimits, type MachineSpace } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Cell } from '../../model/cell.ts';
import { useEngine, useRecorder } from '../../model/engine.ts';
import {
  diskAt, diskDraft, limitDraft, pendingDisk, pendingLimits, resourceUsage, storageUsage,
  type DiskEdits, type MachineEdits,
} from '../../model/environment.ts';
import { useCell } from '../../model/use-cell.ts';
import { Button } from '../../ui/button.tsx';
import { Field } from '../../ui/field.tsx';
import styles from './environment.module.css';
import limits from './resources.module.css';

function limitForm<T>(edits: T) {
  return { edits: new Cell(edits), saving: new Cell(false), error: new Cell<string | undefined>(undefined) };
}

// The Settings tab keeps drafts and pending writes. Only the visible section follows the machine.
export function resourceForms() {
  return {
    guest: limitForm<MachineEdits>({}),
    disk: {
      ...limitForm<DiskEdits>({}),
      applied: new Cell<{ time: number; space: MachineSpace; warning?: string } | undefined>(undefined),
    },
  };
}

type ResourceForms = ReturnType<typeof resourceForms>;

export function ResourcesSection({ resources }: { resources: ResourceForms }) {
  const recorder = useRecorder();
  const supported = useCell(recorder.supported);
  const picture = useCell(recorder.calm);
  const machine = supported ? picture?.machine : undefined;
  const saving = useCell(resources.guest.saving);
  const guest = useGuestLimits(saving, machine?.cpus, machine?.memory.total);
  const usage = supported && resourceUsage(picture, guest.current);
  const disk = machine?.space;
  return (
    <section className={styles.section} aria-labelledby="settings-heading-resources">
      <h2 id="settings-heading-resources">Resources</h2>
      {usage ? (
        <>
          <dl className={styles.values}>
            <dt>CPU</dt><dd>{usage.cpu}</dd>
            <dt>Memory</dt><dd>{usage.memory}</dd>
            {disk && <><dt>Disk</dt><dd>{storageUsage(disk, false)?.amount}</dd></>}
          </dl>
          <h3 className={limits.heading}>Global limits</h3>
          {guest.current && <GuestLimits form={resources.guest} current={guest.current} apply={guest.apply} />}
          {guest.current === null && <span role="status">CPU and memory limits unavailable.</span>}
          {guest.current === undefined && !guest.error && <span role="status">Loading…</span>}
          {guest.error && (
            <div className={styles.actions}>
              <span className={styles.error} role="alert">{guest.error}</span>
              <Button onClick={guest.retry}>Retry</Button>
            </div>
          )}
          {machine && disk?.size !== undefined && disk.deletion?.saved !== null && (
            <DiskLimit form={resources.disk} disk={disk} time={machine.time} />
          )}
        </>
      ) : <span role="status">{supported ? 'Loading…' : 'Unavailable'}</span>}
    </section>
  );
}

function useGuestLimits(saving: boolean, cpus?: number, memory?: number) {
  const { cauldron } = useEngine();
  const [current, setCurrent] = useState<MachineLimits | null>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const request = useRef<AbortController | undefined>(undefined);
  const retry = () => setRevision((value) => value + 1);

  // An explicit budget can match the initial machine. Check on focus even
  // if changes in another window left the sample totals unchanged.
  useEffect(() => {
    // A write can still be in flight from the previous visit to Resources.
    if (saving || cpus === undefined || memory === undefined) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    window.addEventListener('focus', retry, { signal });
    setError(undefined);
    cauldron.machineLimits({ signal }).then(
      (value) => {
        if (!signal.aborted) setCurrent(value);
      },
      (reason) => {
        if (signal.aborted) return;
        if (isUnsupported(reason)) setCurrent(null);
        else setError(messageOf(reason));
      },
    );
    return () => controller.abort();
  }, [cauldron, cpus, memory, revision, saving]);

  async function apply(next?: MachineLimits) {
    const saved = await (next ? cauldron.setMachineLimits(next) : cauldron.resetMachineLimits());
    // An earlier read must not replace the saved policy.
    request.current?.abort();
    setCurrent(saved);
    retry();
  }

  return { current, error, retry, apply };
}

function GuestLimits({ form, current, apply }: {
  form: ResourceForms['guest'];
  current: MachineLimits;
  apply: (next?: MachineLimits) => Promise<void>;
}) {
  const edits = useCell(form.edits);
  useLayoutEffect(() => form.edits.update((before) => pendingLimits(current, before)), [current, form]);
  const draft = limitDraft(current, edits);

  function edit(change: typeof edits) {
    form.edits.set(pendingLimits(current, { ...edits, ...change }));
  }

  async function save() {
    await apply(draft.next);
    form.edits.set({});
  }

  return (
    <LimitForm form={form} label="CPU and memory" action="Apply machine limits" draft={draft}
      toggle={(enabled) => edit({ enabled })} save={save}>
      <label className={limits.row}>
        CPU
        <select aria-label="CPU limit" value={draft.next?.cpus}
          onChange={(event) => edit({ cores: Number(event.target.value) })}>
          {[1, 2, 3, 4].map((count) => <option key={count} value={count}>{count}</option>)}
        </select>
      </label>
      <div className={limits.row}>
        <label htmlFor="settings-memory">Memory</label>
        <Field id="settings-memory" aria-label="Memory limit (MiB)" inputMode="numeric" hint="MiB"
          value={draft.value} problem={draft.problem} onChange={(text) => edit({ text })} />
      </div>
    </LimitForm>
  );
}

function DiskLimit({ form, disk, time }: { form: ResourceForms['disk']; disk: MachineSpace; time: number }) {
  const { cauldron } = useEngine();
  const edits = useCell(form.edits);
  const recorder = useRecorder();
  const applied = useCell(form.applied);
  const current = diskAt(disk, time, applied);
  useLayoutEffect(() => {
    if (applied && time > applied.time) form.applied.set(undefined);
  }, [applied, time, form]);
  useLayoutEffect(() => {
    form.edits.update((before) => pendingDisk(current, before));
  }, [current.size, current.configured, form]);
  const draft = diskDraft(current, edits);

  function edit(change: typeof edits) {
    form.edits.set(pendingDisk(current, { ...edits, ...change }));
  }

  async function save() {
    if (draft.enabled && draft.next === undefined) return;
    const saved = await (draft.next === undefined ? cauldron.resetDiskSize() : cauldron.resizeDisk(draft.next));
    // Read after the write to compare timestamps from the same machine clock.
    try {
      const sample = await cauldron.machine();
      form.applied.set({ time: sample.time, space: sample.space ?? saved });
    } catch {
      form.applied.set({ time: recorder.latest.get()?.machine.time ?? time, space: saved, warning: 'Disk limit saved despite refresh failure.' });
    }
    form.edits.set({});
  }

  return (
    <LimitForm form={form} label="Disk" action="Apply disk limit" draft={{ ...draft, note: applied?.warning ?? draft.note }}
      toggle={disk.configured === undefined ? undefined : (enabled) => edit({ enabled })} save={save}>
      <div className={limits.row}>
        <label htmlFor="settings-disk">Size</label>
        <Field id="settings-disk" aria-label="Disk size (GB)" inputMode="decimal" hint="GB"
          value={draft.value} problem={draft.problem} onChange={(text) => edit({ text })} />
      </div>
    </LimitForm>
  );
}

interface LimitFormProps {
  form: ResourceForms['guest'] | ResourceForms['disk'];
  label: string;
  action: string;
  draft: { enabled: boolean; changed: boolean; problem?: string; note?: string };
  toggle?: (enabled: boolean) => void;
  save: () => Promise<void>;
  children: ReactNode;
}

function LimitForm({ form, label, action, draft, toggle, save, children }: LimitFormProps) {
  const saving = useCell(form.saving);
  const error = useCell(form.error);
  const { enabled, changed, problem, note } = draft;
  const checkbox = useRef<HTMLInputElement>(null);
  const restoreFocus = useRef(false);

  // Applying a change removes the button. Keep keyboard navigation in this group.
  useLayoutEffect(() => {
    if (saving || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (document.hasFocus() && document.activeElement === document.body) checkbox.current?.focus();
  }, [saving, changed]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!changed || problem || saving) return;
    restoreFocus.current = event.currentTarget.contains(document.activeElement);
    form.saving.set(true);
    form.error.set(undefined);
    try {
      await save();
    } catch (reason) {
      form.error.set(messageOf(reason));
    } finally {
      form.saving.set(false);
    }
  }

  return (
    <form className={limits.group} onSubmit={submit} aria-busy={saving} onChange={() => form.error.set(undefined)}>
      <fieldset className={limits.form} disabled={saving}>
        {toggle ? (
          <label className={styles.setting}>
            <input ref={checkbox} type="checkbox" checked={enabled} onChange={(event) => toggle(event.target.checked)} />
            {label}
          </label>
        ) : <legend>{label}</legend>}
        {enabled && children}
        {changed && <Button type="submit" look="solid" aria-label={action} disabled={!!problem}>Apply</Button>}
        {problem || error ? <span role="alert" className={styles.error}>{problem ?? error}</span>
          : note && <span role="status">{note}</span>}
      </fieldset>
    </form>
  );
}
