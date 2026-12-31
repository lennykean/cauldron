import { restorePreset, toggleCommand, type CommandRow } from '../../model/command-form.ts';
import type { AgentPreferencesMutationData } from '../../protocol.ts';
import styles from './settings.module.css';

interface HarnessRowProps {
  row: CommandRow;
  disabled: boolean;
  onChange(mutation: AgentPreferencesMutationData): void;
}

export function HarnessRow({ row, disabled, onChange }: HarnessRowProps) {
  if (row.removed) {
    return (
      <button
        type="button"
        className={styles.secondaryButton}
        disabled={disabled}
        onClick={() => onChange(restorePreset(row.id))}
      >
        Restore {row.name}
      </button>
    );
  }

  return (
    <div className={styles.controls}>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={row.enabled}
          disabled={disabled}
          onChange={event => onChange(toggleCommand(row, event.target.checked))}
        />
        Enabled
      </label>
    </div>
  );
}
