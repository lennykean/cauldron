// The value of a variable. A password is not on the screen before somebody wants to see it.

import { useState } from 'react';
import { isSecret } from '../model/password.ts';
import { IconButton } from './button.tsx';
import { CopyButton } from './copy.tsx';

export function GivenValue({ name, value, className }: { name: string; value: string; className?: string }) {
  const [isShown, setShown] = useState(!isSecret(name));
  return (
    <>
      <span className={className} data-cut>
        {isShown ? value : '••••••••••••'}
      </span>
      {isSecret(name) && <IconButton small icon={isShown ? 'hide' : 'show'} label={isShown ? 'Hide' : 'Show'} onClick={() => setShown(!isShown)} />}
      <CopyButton small label={`Copy the value of ${name}`} text={value} />
    </>
  );
}
