import { Fragment, useId, type KeyboardEvent, type ReactNode } from 'react';
import { commandFields, type CommandField, type CommandFormDraft } from '../../model/command-form.ts';
import styles from './settings.module.css';

export interface CommandFormProps {
  form: CommandFormDraft;
  editing: boolean;
  mcp?: { checkbox: ReactNode };
  onChangeName(value: string): void;
  onChangeCommand(field: CommandField, value: string): void;
  onKeyDown(event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): void;
  onSubmit(): void;
  onCancel(): void;
  onRemove?: () => void;
}

const labels = {
  installCommand: 'Install Command',
  installArguments: 'Install arguments',
  mcpInstallCommand: 'MCP Install Command',
  command: 'Start Command',
  arguments: 'Start arguments',
};

export function CommandForm({
  form,
  editing,
  mcp,
  onChangeName,
  onChangeCommand,
  onKeyDown,
  onSubmit,
  onCancel,
  onRemove,
}: CommandFormProps) {
  const errorId = useId();

  return (
    <div className={styles.fields} aria-busy={form.submitting || undefined}>
      {form.mode !== 'preset' && (
        <label className={styles.formField}>
          <span>Name</span>
          <input
            name="agent-name"
            type="text"
            className={styles.textInput}
            placeholder="Optional"
            value={form.name}
            onChange={event => onChangeName(event.target.value)}
            onKeyDown={onKeyDown}
          />
        </label>
      )}
      {commandFields.filter(field => mcp || field !== 'mcpInstallCommand').map(field => (
        <Fragment key={field}>
        {field === 'mcpInstallCommand' && mcp?.checkbox}
        <label className={styles.formField}>
          <span>{field === 'arguments' || field === 'installArguments' ? 'Arguments' : labels[field]}</span>
          <textarea
            rows={1}
            className={`${styles.textInput} ${styles.monoInput}`}
            spellCheck={false}
            value={form[field]}
            aria-label={labels[field]}
            aria-invalid={form.invalidField === field || undefined}
            aria-describedby={form.invalidField === field ? errorId : undefined}
            onChange={event => onChangeCommand(field, event.target.value)}
            onKeyDown={onKeyDown}
          />
        </label>
        </Fragment>
      ))}
      {form.error && (
        <span id={errorId} role="alert" className={styles.error}>
          {form.error}
        </span>
      )}
      <div className={styles.formActions}>
        <button
          type="button"
          className={styles.primaryButton}
          disabled={!editing || form.submitting || form.blocked}
          onClick={onSubmit}
        >
          Save
        </button>
        <button type="button" className={styles.secondaryButton} disabled={!editing} onClick={onCancel}>
          Cancel
        </button>
        {form.mode !== 'add' && (
          <button
            type="button"
            className={styles.remove}
            aria-label={`Remove ${form.name || form.command}`}
            disabled={!onRemove}
            onClick={onRemove}
          >
            Remove
          </button>
        )}
      </div>
    </div>
  );
}
