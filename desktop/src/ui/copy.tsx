import { useEffect, useState } from 'react';
import { useHost } from '../host/host.ts';
import { IconButton } from './button.tsx';

/** Copies a text, and shows that it has done so. */
export function CopyButton({ text, label = 'Copy', small }: { text: string | (() => string); label?: string; small?: boolean }) {
  const host = useHost();
  const [copied, setCopied] = useState(0);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(0), 1400);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <IconButton
      icon={copied ? 'check' : 'copy'}
      label={copied ? 'Copied' : label}
      small={!!small}
      onClick={() => {
        host.do({ action: 'copy', text: typeof text === 'string' ? text : text() });
        setCopied((now) => now + 1);
      }}
    />
  );
}
