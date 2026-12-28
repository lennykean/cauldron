import { messageOf } from '@cauldron/shared';
import { Fragment, useEffect, useRef, useState, type FormEvent } from 'react';
import { takenPort, whyTaken } from '../../model/making.ts';
import { isPassword } from '../../model/password.ts';
import { useSuggested } from '../../model/use-suggested.ts';
import { Button } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { Field } from '../../ui/field.tsx';
import styles from './rows.module.css';

interface WantsProps {
  name: string;
  wanted: readonly string[];
  /** Each alternative replaces the requested variable. */
  others: readonly string[];
  lines: readonly string[];
  isAwaited: boolean;
  onAsked(): void;
  isCalm: boolean;
  /** `madeUp` lists only variables submitted with unchanged suggestions. */
  onAnswer(variables: Record<string, string>, madeUp: string[]): Promise<void>;
  onLogs?(): void;
}

const isTyping = (): boolean => document.activeElement instanceof HTMLInputElement && document.activeElement.value !== '';

export function Wants({ name, wanted, others, lines, isAwaited, onAsked, isCalm, onAnswer, onLogs }: WantsProps) {
  const [names, setNames] = useState(wanted);
  const suggest = useSuggested();
  const [suggested] = useState(() => Object.fromEntries(wanted.filter(isPassword).map((variable) => [variable, suggest(name, variable)])));
  const [values, setValues] = useState<Record<string, string>>(suggested);
  const [isSent, setSent] = useState(false);
  const [problem, setProblem] = useState<string>();
  const form = useRef<HTMLFormElement>(null);
  const [first] = names;
  useEffect(() => {
    if (names !== wanted || (isAwaited && isCalm && !isTyping())) form.current?.querySelector('input')?.select();
    if (isAwaited) onAsked();
    // Only a new prompt or a switch of variable may take focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [first, isAwaited]);
  const isReady = names.every((name) => values[name]?.trim());
  const madeUpNames = names.filter((name) => suggested[name] && values[name] === suggested[name]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!isReady || isSent) return;
    setSent(true);
    setProblem(undefined);
    try {
      await onAnswer(Object.fromEntries(names.map((name) => [name, values[name]!])), madeUpNames);
    } catch (error) {
      const text = messageOf(error);
      const taken = takenPort(text);
      setProblem(taken ? whyTaken(taken) : text);
    } finally {
      setSent(false);
    }
  };
  const alternatives = [...wanted, ...others].filter((name) => !names.includes(name));
  return (
    <>
      <form ref={form} className={classes(styles.below, styles.question)} aria-label={`Environment variables · ${name}`} onSubmit={(event) => void submit(event)} onChange={() => setProblem(undefined)}>
        {names.map((variable) => (
          <Fragment key={variable}>
            <span>
              <strong className={styles.mono}>{variable}</strong>
            </span>
            <Field className={styles.value} mono readOnly={isSent} aria-label={variable} value={values[variable] ?? ''} onChange={(value) => setValues((all) => ({ ...all, [variable]: value }))} />
          </Fragment>
        ))}
        <Button look="solid" small type="submit" disabled={!isReady || isSent}>
          Run
        </Button>
        {madeUpNames.length > 0 && <span className={styles.soft}>Generated</span>}
        {problem && (
          <p className={styles.problem} role="alert">
            {problem}
          </p>
        )}
      </form>
      {alternatives.length > 0 && (
        <p className={classes(styles.below, styles.also)}>
          Or set{' '}
          {alternatives.map((variable, i) => (
            <Fragment key={variable}>
              {i > 0 && (i === alternatives.length - 1 ? ' or ' : ', ')}
              <Button
                link
                className={styles.mono}
                disabled={isSent}
                onClick={() => {
                  setProblem(undefined);
                  setNames([variable]);
                }}
              >
                {variable}
              </Button>
            </Fragment>
          ))}
        </p>
      )}
      {(lines.length > 0 || onLogs) && (
        <p className={classes(styles.below, styles.line)}>
          {!problem && lines.map((line) => line.trim()).join(' ')}{' '}
          {onLogs && (
            <Button link onClick={onLogs}>
              Log
            </Button>
          )}
        </p>
      )}
    </>
  );
}
