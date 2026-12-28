import { useId, useState } from 'react';
import { isAddress } from '@cauldron/shared';
import { saveProxy } from '../proxy.ts';

/** Asks for another address of the development proxy. Everything that uses it notices the change. */
export function ProxyForm() {
  const [address, setAddress] = useState('');
  const [isInvalid, setInvalid] = useState(false);
  const id = useId();

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setInvalid(!isAddress(address.trim()));
    if (isAddress(address.trim())) void saveProxy(address.trim());
  };

  return (
    <form onSubmit={submit} noValidate>
      <label htmlFor={id}>Proxy address</label>
      <input id={id} value={address} onChange={(event) => setAddress(event.target.value)} placeholder="http://127.0.0.1:23750/#..." spellCheck={false} autoComplete="off" aria-invalid={isInvalid} aria-describedby={isInvalid ? `${id}-error` : undefined} />
      {isInvalid && (
        <p id={`${id}-error`} role="alert" className="error">
          Paste the complete address, with the part after #.
        </p>
      )}
      <div className="buttons">
        <button type="submit" className="button">
          Connect
        </button>
        <button type="button" className="button secondary" onClick={() => void saveProxy()}>
          Work Without Docker
        </button>
      </div>
    </form>
  );
}
