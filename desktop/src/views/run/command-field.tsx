import { useMemo } from 'react';
import { commandText, fromCommand, type RunOptions } from '../../model/run-options.ts';
import { CopyButton } from '../../ui/copy.tsx';
import styles from './run.module.css';

export interface CommandDraft {
  text: string;
  problem?: string;
}

interface CommandProps {
  options: RunOptions;
  onChange(options: RunOptions): void;
  draft?: CommandDraft;
  onDraft(draft?: CommandDraft): void;
}

/** The command that does the same as the form. Whoever knows it can write it, or paste one. */
export function CommandField({ options, onChange, draft, onDraft }: CommandProps) {
  const text = useMemo(() => commandText(options, 80), [options]);
  if (!text) return null;
  const shown = draft?.text ?? text;
  const problem = draft?.problem;
  const write = (next: string) => {
    try {
      onChange(fromCommand(next));
      onDraft({ text: next });
    } catch (error) {
      onDraft({ text: next, problem: (error as Error).message });
    }
  };
  return (
    <div className={styles.command} data-bad={problem ? '' : undefined}>
      <textarea
        aria-label={options.createOnly ? 'docker create command' : 'docker run command'}
        aria-invalid={!!problem}
        spellCheck={false}
        rows={shown.split('\n').length}
        value={shown}
        onChange={(event) => write(event.target.value)}
        onBlur={() => {
          if (!problem) onDraft(undefined);
        }}
      />
      <CopyButton label="Copy Command" text={shown} />
      {problem && (
        <p className={styles.failed} role="alert">
          {problem}.{' '}
          <button type="button" className={styles.link} onClick={() => onDraft(undefined)}>
            Undo
          </button>
        </p>
      )}
    </div>
  );
}
