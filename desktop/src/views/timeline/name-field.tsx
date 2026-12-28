import { useEffect, useRef, useState } from 'react';
import styles from './thread.module.css';

interface NameFieldProps {
  name: string;
  /** Without a name if somebody has changed their mind. With a key, the keyboard needs another place to be. */
  onDone(name: string | undefined, isByKey: boolean): void;
}

/** Changes a name where it is. Enter keeps it, and so does going somewhere else. Escape does not. */
export function NameField({ name, onDone }: NameFieldProps) {
  const [text, setText] = useState(name);
  const input = useRef<HTMLInputElement>(null);
  const isDone = useRef(false);
  useEffect(() => input.current!.select(), []);
  const done = (name: string | undefined, isByKey: boolean) => {
    if (isDone.current) return;
    isDone.current = true;
    onDone(name, isByKey);
  };
  return (
    <input
      ref={input}
      autoFocus
      className={styles.field}
      aria-label="Name"
      placeholder="Name"
      spellCheck={false}
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={() => done(text, false)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') done(text, true);
        else if (event.key === 'Escape') done(undefined, true);
        event.stopPropagation();
      }}
    />
  );
}
