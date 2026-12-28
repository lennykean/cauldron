import { useEffect, useRef, type ComponentProps, type ReactNode, type Ref } from 'react';
import { classes } from './classes.ts';
import styles from './field.module.css';
import { Icon, type IconName } from './icon.tsx';

interface FieldProps extends Omit<ComponentProps<'input'>, 'onChange'> {
  icon?: IconName;
  mono?: boolean;
  /** At the end of the field, for example a unit or a shortcut. */
  hint?: ReactNode;
  /** What holds while the field is empty, in words. A `placeholder` shows an example instead. */
  otherwise?: string;
  problem?: string;
  /** Shown in the tooltip, if there is no problem. */
  tip?: string;
  onChange(value: string): void;
  ref?: Ref<HTMLInputElement>;
}

/** A line of text. */
export function Field({ icon, mono, hint, otherwise, placeholder, problem, tip, onChange, className, ref, ...props }: FieldProps) {
  return (
    <label className={classes(styles.field, mono && styles.mono, className)} data-bad={problem ? '' : undefined} data-tip={problem ?? tip}>
      {icon && <Icon name={icon} />}
      <input ref={ref} type="text" spellCheck={false} autoComplete="off" autoCapitalize="off" aria-invalid={!!problem} aria-description={tip} placeholder={otherwise ?? placeholder} data-words={otherwise ? '' : undefined} onChange={(event) => onChange(event.target.value)} {...props} />
      {hint && <span className={styles.hint}>{hint}</span>}
    </label>
  );
}

export function Labeled({ label, problem, children }: { label: ReactNode; problem?: string; children: ReactNode }) {
  return (
    <div className={styles.label}>
      <span>{label}</span>
      {children}
      {problem && <span className={styles.problem}>{problem}</span>}
    </div>
  );
}

export function Check({ checked, mixed = false, onChange, children, ...props }: { checked: boolean; mixed?: boolean; onChange(checked: boolean): void; children?: ReactNode; 'aria-label'?: string }) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current!.indeterminate = mixed;
  }, [mixed]);
  return (
    <label className={styles.check}>
      <input ref={input} type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} {...props} />
      {children}
    </label>
  );
}

export function Select<T extends string>({ value, options, onChange, label }: { value: T; options: { value: T; label: string }[]; onChange(value: NoInfer<T>): void; label: string }) {
  return (
    <select className={styles.select} aria-label={label} value={value} onChange={(event) => onChange(event.target.value as T)}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  );
}
