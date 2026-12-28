// Disk usage by category, and the remaining allowance when a limit is set.

import type { Kept, MachineSpace } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useRef, useState, type FormEvent } from 'react';
import { checkSize, diskLimitGB, readSize } from '../../../../extension/container-tools/src/room-words.ts';
import { useEngine } from '../../model/engine.ts';
import { bytes } from '../../model/format.ts';
import type { Space } from '../../model/space.ts';
import { Button } from '../../ui/button.tsx';
import { Field } from '../../ui/field.tsx';
import styles from './space.module.css';

/** From here on, somebody who compares with the numbers of their browser wants to know why. */
const WORTH_A_LINE = 1e9;
/** Less of the bar than this would look larger than it is. The words below name it all the same. */
const VISIBLE = 0.001;

interface DiskProps {
  space: Space;
  /** Nothing if nobody has measured it yet. */
  disk: MachineSpace | undefined;
  kept: Kept;
  onFind(text: string): void;
  onResized(): void;
}

export function Disk({ space: { shares, size: used, other, hasBreakdown }, disk, kept, onFind, onResized }: DiskProps) {
  // Keep the form mounted if a refresh misses the disk while a request is pending.
  const [editing, setEditing] = useState<MachineSpace>();
  // A browser quota can exceed the space left on the computer.
  const free = disk?.configured === false ? undefined : disk?.free;
  const quota = disk?.size !== undefined && !disk.isDiskFull && disk.most != null && disk.most < disk.size ? 'Browser quota' : undefined;
  const parts = shares.filter(({ size }) => size > 0);
  const segments = hasBreakdown ? [...parts, { id: 'other', name: 'Other', size: other }] : [{ id: 'used', name: 'Used', size: used }];
  const whole = used + (free ?? 0);
  const inFiles = kept.total !== null && kept.total - used > WORTH_A_LINE ? kept.total : undefined;
  const about = [
    ...(disk?.raisedFrom ? [`Default limit ${bytes(disk.raisedFrom)}`] : []),
    ...(inFiles ? [`Total with reserve ${bytes(inFiles)}`] : []),
  ].join('\n') || undefined;
  return (
    <section className={styles.disk} aria-label="The disk">
      {/* The words below it say the same, so only they are read aloud. */}
      <div className={styles.shares} aria-hidden="true">
        {segments.filter(({ size }) => size > 0 && size / whole >= VISIBLE).map(({ id, name, size }) => (
          <i key={id} data-share={id} data-tip={`${name}: ${bytes(size)}, ${percent(size / whole)}`} style={{ flexGrow: size / whole }} />
        ))}
        {free !== undefined && free > 0 && <i data-share="free" data-tip={`Free: ${bytes(free)}, ${percent(free / whole)}`} style={{ flexGrow: free / whole }} />}
      </div>
      <div className={styles.legend}>
        {parts.map(({ id, name, size, find }) => (
          <button key={id} type="button" className={styles.share} data-tip={`Filter ${name === 'Cauldron files' ? name : name.toLowerCase()}`} onClick={() => onFind(find)}>
            {hasBreakdown && <i data-share={id} />}
            {name}{hasBreakdown && <strong> {bytes(size)}</strong>}
          </button>
        ))}
        {other > 0 && (
          <span>
            <i data-share="other" />
            Other <strong>{bytes(other)}</strong>
          </span>
        )}
        {disk && free !== undefined && disk.size !== undefined && (
          <span tabIndex={quota ? 0 : undefined} data-tip={quota} aria-description={quota}>
            <i data-share="free" />
            Free <strong>{bytes(free)}</strong>
          </span>
        )}
        {disk?.size !== undefined && !editing && (
          <Button link tip={about} aria-description={about} onClick={() => setEditing(disk)}>
            {disk.configured === false ? 'Set limit…' : 'Resize…'}
          </Button>
        )}
      </div>
      {editing && <ChangeSize disk={disk ?? editing} used={used} onEnd={(hasChanged) => (setEditing(undefined), hasChanged && onResized())} />}
    </section>
  );
}

const percent = (share: number): string => (share < 0.01 ? 'less than 1%' : `${Math.round(share * 100)}%`);

function ChangeSize({ disk, used, onEnd }: { disk: MachineSpace; used: number; onEnd(hasChanged: boolean): void }) {
  const { cauldron } = useEngine();
  const [text, setText] = useState(() => diskLimitGB({ ...disk, used }));
  const [refused, setRefused] = useState<string>();
  const [saving, setSaving] = useState(false);
  // A second event can arrive before the disabled controls render.
  const pending = useRef(false);
  const cancel = () => {
    if (!pending.current) onEnd(false);
  };
  // The numbers of the list are newer than those of the machine.
  const { problem = refused, note } = checkSize(text, { ...disk, used });
  const change = async (event: FormEvent) => {
    event.preventDefault();
    if (problem || pending.current) return;
    pending.current = true;
    setSaving(true);
    try {
      await cauldron.resizeDisk(readSize(text)!);
    } catch (error) {
      pending.current = false;
      setSaving(false);
      setRefused(messageOf(error));
      return;
    }
    onEnd(true);
  };
  return (
    <form
      className={styles.resize}
      aria-busy={saving}
      onSubmit={change}
      onKeyDown={(event) => {
        // The page has its own keys for the list.
        event.stopPropagation();
        if (event.key === 'Escape') cancel();
      }}
    >
      <Field
        autoFocus
        readOnly={saving}
        value={text}
        onChange={(next) => (setText(next), setRefused(undefined))}
        onFocus={(event) => event.target.select()}
        hint="GB"
        inputMode="decimal"
        problem={problem}
        aria-label="Disk size in GB"
      />
      <Button look="solid" type="submit" disabled={saving || !!problem}>
        {disk.configured === false ? 'Set limit' : 'Resize'}
      </Button>
      <Button disabled={saving} onClick={cancel}>Cancel</Button>
      <p role="status" className={problem ? styles.bad : undefined}>
        {saving ? 'Saving…' : problem ?? note}
      </p>
    </form>
  );
}
