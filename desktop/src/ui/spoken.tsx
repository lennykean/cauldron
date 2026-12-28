import { useEffect, useRef, useState } from 'react';
import styles from './spoken.module.css';

/** Time for a screen reader to finish a sentence before the next one comes. */
const PAUSE = 5000;

/** Says what `newsOf` finds between two values. It cannot be seen. */
export function Spoken<T>({ value, newsOf }: { value: T; newsOf(before: T, after: T): string[] }) {
  const last = useRef(value);
  const waiting = useRef<string[]>([]);
  const pause = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [text, setText] = useState('');
  useEffect(() => {
    waiting.current.push(...newsOf(last.current, value));
    last.current = value;
    const say = () => {
      pause.current = undefined;
      if (waiting.current.length === 0) return;
      setText(waiting.current.splice(0).join(' '));
      pause.current = setTimeout(say, PAUSE);
    };
    if (!pause.current) say();
  }, [value, newsOf]);
  useEffect(() => () => clearTimeout(pause.current), []);
  return (
    <p className={styles.spoken} role="status">
      {text}
    </p>
  );
}
