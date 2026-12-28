import { ApiError, type Bridge, type NetworkState } from '@cauldron/api-client';
import { nameOf, readBridgeAddress } from '@cauldron/shared';
import { useRef, useState, type FormEvent } from 'react';
import { AddressPolicy, normalizeAddress, parseAddress } from '../../../../machine/src/addresses.ts';
import { useHost } from '../../host/host.ts';
import { isTaken, optionFor, pendingForwards, refusals, stageOf } from '../../model/bridge.ts';
import { useEngine, useLists, useOutside } from '../../model/engine.ts';
import { shownPorts } from '../../model/ports.ts';
import { Button } from '../../ui/button.tsx';
import { CopyButton } from '../../ui/copy.tsx';
import { Field } from '../../ui/field.tsx';
import { useBridgeLaunch } from '../bridge/installer.tsx';
import styles from './bridge-section.module.css';
import settings from './settings.module.css';

// The bridge's diagnostic can contain the remote endpoint or a server's reply.
const problems: Record<NonNullable<Bridge['problem']>, string> = {
  unreachable: 'Unreachable · Retrying…',
  wrongToken: 'Wrong token',
  wrongVersion: 'Incompatible version',
  tooManyClients: 'Too many clients',
  broken: 'Connection failed',
  closed: 'Connection closed',
};

export function BridgeSection() {
  const outside = useOutside();
  return (
    <section aria-labelledby="settings-bridge">
      <h2 id="settings-bridge">Bridge</h2>
      {outside === undefined ? <span role="status">Loading…</span> : !outside?.origin ? (
        <span role="status">Bridge unavailable</span>
      ) : (
        <>
          <Connection outside={outside} />
          <Inbound outside={outside} />
          <Outbound outside={outside} />
        </>
      )}
    </section>
  );
}

function Connection({ outside }: { outside: NetworkState }) {
  const host = useHost();
  const { cauldron } = useEngine();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { bridge } = outside;
  const launch = useBridgeLaunch(`cauldron-bridge --origin ${outside.origin}`);
  const stage = stageOf(bridge);
  // The engine keeps trying across restarts until the choice is cleared, even when status is "off".
  const enabled = bridge !== null;
  const status = stage === 'on' ? 'Connected' : bridge?.problem ? problems[bridge.problem] : enabled ? 'Connecting…' : 'Off';
  async function connectServer() {
    setBusy(true);
    setError('');
    try {
      // An empty address selects the server of this page. Its token stays on the server.
      await cauldron.network.useBridge({});
    } catch {
      setError('Cannot connect to the page server.');
    } finally {
      setBusy(false);
    }
  }

  function connect() {
    setError('');
    if (bridge?.own ?? outside.own) void connectServer();
    else host.do({ action: 'bridge', on: true });
  }

  return (
    <div className={styles.group}>
      <div className={styles.row}>
        <h3>Connection</h3>
        <span role="status" className={stage === 'stuck' ? settings.error : styles.detail}>{status}</span>
        {bridge && <span>{bridge.own ? 'Page server' : bridge.url ? 'Custom address' : 'Local bridge'}</span>}
      </div>
      {launch.installer}
      <label className={settings.check}>
        <input type="checkbox" checked={enabled} disabled={busy}
          onChange={() => enabled ? host.do({ action: 'bridge', on: false }) : connect()} />
        Connect automatically
      </label>
      <div className={styles.row}>
        {stage === 'stuck' && <Button look="solid" disabled={busy} onClick={connect}>Retry</Button>}
        {outside.own && !bridge && (
          <Button look="outlined" disabled={busy} onClick={connectServer}>Use page server</Button>
        )}
        <button type="button" className={settings.secondaryButton} onClick={() => host.do({
          action: 'open', view: 'bridge', params: { installedPath: launch.installedPath },
        })}>
          {stage === 'off' ? 'Set up bridge…' : stage === 'on' || bridge?.own ? 'Open Bridge' : 'Command and token…'}
        </button>
      </div>
      {error && <span role="alert" className={settings.error}>{error}</span>}
      <CustomBridge launch={launch} connected={stage === 'on'} />
    </div>
  );
}

function CustomBridge({ launch, connected }: { launch: ReturnType<typeof useBridgeLaunch>; connected: boolean }) {
  const host = useHost();
  const token = useRef<HTMLInputElement>(null);
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  function connect(event: FormEvent) {
    event.preventDefault();
    const endpoint = url.trim() ? URL.parse(url.trim()) : undefined;
    if (endpoint !== undefined) {
      const local = endpoint?.protocol === 'ws:' && ['127.0.0.1', 'localhost'].includes(endpoint.hostname);
      if (!endpoint || (!local && endpoint.protocol !== 'wss:') || endpoint.username || endpoint.password || /[?#]/.test(endpoint.href)) {
        return setError('A local ws:// or secure wss:// address is required.');
      }
    }
    // The host also uses this token in a shell command. Only the visible URL can change its destination.
    const address = readBridgeAddress(token.current!.value);
    if (!address || address.url || !/^[A-Za-z0-9_./+=-]+$/.test(address.token)) return setError('Invalid bridge token.');
    token.current!.value = '';
    setError('');
    host.do({ action: 'bridge', on: true, address: { token: address.token, url: endpoint?.href } });
  }

  return (
    <details className={styles.custom} onToggle={event => {
      if (!event.currentTarget.open) {
        if (token.current) token.current.value = '';
        setError('');
      }
    }}>
      <summary>Custom bridge</summary>
      <div className={styles.row}>{launch.choice}</div>
      <div className={styles.row}>
        <code>{launch.command}</code>
        <CopyButton key={launch.command} text={launch.command} label="Copy command" />
      </div>
      <form className={styles.form} onSubmit={connect} onChange={() => setError('')}>
        <label htmlFor="bridge-url">WebSocket URL</label>
        <Field id="bridge-url" mono placeholder="ws://127.0.0.1:22853/" value={url} onChange={setUrl} />
        <label htmlFor="bridge-token">Token</label>
        <input ref={token} id="bridge-token" className={settings.textInput} type="password" autoComplete="off" required />
        <span className={styles.detail}>
          {connected ? 'Switching bridges closes existing connections and routes traffic through the new bridge.'
            : 'The bridge receives outbound traffic and opens forwarded ports.'}
        </span>
        <Button type="submit" look="solid">Connect</Button>
        {error && <span className={settings.error} role="alert">{error}</span>}
      </form>
    </details>
  );
}

function Inbound({ outside }: { outside: NetworkState }) {
  const host = useHost();
  const { cauldron } = useEngine();
  const { containers, known, status } = useLists();
  const ports = shownPorts(containers, outside);
  const pending = pendingForwards(outside);
  const connected = stageOf(outside.bridge) === 'on';
  const [container, setContainer] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const port = Number(text);
  const valid = /^\d{1,5}$/.test(text) && port >= 1 && port <= 65535;
  const selected = containers.find(c => c.Id === container);
  const current = [...outside.ports, ...pending].some(p => p.container === container && p.port === port);
  const disabled = !selected || !valid || busy || current;

  async function forward(open: boolean, id: string, inside: number) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (open) await cauldron.network.openPort(id, inside);
      else await cauldron.network.closePort(id, inside);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'forwardRollbackFailed') setError('Cannot save or undo the forward.');
      else if (open && error instanceof ApiError && error.status === 409) setError('Forward limit reached.');
      else setError(open ? 'Cannot forward port.' : 'Cannot remove forward.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.group}>
      <div className={styles.row}>
        <h3>Inbound access</h3>
        <button type="button" className={styles.link} onClick={() => host.do({ action: 'open', view: 'containers', params: {} })}>
          Open Containers
        </button>
      </div>
      {status === 'failed' ? <span role="alert" className={settings.error}>Containers unavailable</span>
        : !known.has('container') ? <span role="status">Loading…</span>
        : (
          <>
            {containers.length === 0 ? <span className={styles.detail}>No containers</span> : (
              <form className={styles.form} aria-busy={busy} onChange={() => setError('')}
                onSubmit={event => {
                  event.preventDefault();
                  if (!disabled) void forward(true, container, port);
                }}>
                <label htmlFor="bridge-container">Container</label>
                <select id="bridge-container" disabled={busy} value={selected?.Id ?? ''} onChange={event => setContainer(event.target.value)}>
                  <option value="">Select container</option>
                  {containers.map(c => <option key={c.Id} value={c.Id}>{nameOf(c)}</option>)}
                </select>
                <label htmlFor="bridge-port">TCP port</label>
                <Field id="bridge-port" inputMode="numeric" disabled={busy} placeholder="1–65535" value={text}
                  onChange={setText} problem={text && !valid ? 'Invalid port.' : undefined} />
                <span className={styles.detail}>Forwards persist across restarts and allow access from localhost and previews.</span>
                <Button type="submit" look="solid" disabled={disabled}>Forward port</Button>
              </form>
            )}
            {error && <span role="alert" className={settings.error}>{error}</span>}
            <ul aria-live="polite">
              {ports.map(({ container, port, inside, protocol }) => {
                const tcp = protocol === 'tcp' && outside.ports.find(p => p.container === container.Id && p.hostPort === port);
                const taken = connected && (tcp ? tcp.onThisPc === 'inUse' : isTaken(outside, container.Id, port, protocol));
                return (
                  <li key={`${container.Id}/${port}/${protocol}`} className={styles.row}>
                    <code>localhost:{port}/{protocol}</code>
                    <button type="button" className={styles.link} onClick={() => host.do({
                      action: 'open', view: 'container', params: { container: container.Id, tab: 'configuration' },
                    })}>
                      {nameOf(container)}:{inside}
                    </button>
                    {taken ? <span className={settings.error}>Port in use</span>
                      : (!connected || (tcp && tcp.onThisPc === 'off')) && <span className={styles.detail}>Inactive</span>}
                    {tcp && outside.requested?.some(p => p.unsaved && p.container === container.Id && p.port === inside) &&
                      <span className={settings.error}>Unsaved</span>}
                    {tcp && tcp.openedBy === 'request' ? (
                      <Button small look="outlined" disabled={busy} aria-label={`Remove forward ${port}`}
                        onClick={() => forward(false, container.Id, inside)}>Remove forward</Button>
                    ) : <span className={styles.detail}>{tcp && tcp.openedBy === 'program' ? 'Automatic' : 'Published'}</span>}
                  </li>
                );
              })}
              {pending.map(({ container, port, unsaved }) => {
                const known = containers.find(c => c.Id === container);
                const target = `${known ? nameOf(known) : container.slice(0, 12)}:${port}`;
                return (
                  <li key={`${container}/${port}/request`} className={styles.row}>
                    <code>{target}</code>
                    <span className={styles.detail}>{known ? 'Inactive' : 'Container unavailable'}</span>
                    {unsaved && <span className={settings.error}>Unsaved</span>}
                    <Button small look="outlined" disabled={busy} aria-label={`Remove forward ${target}`}
                      onClick={() => forward(false, container, port)}>Remove forward</Button>
                  </li>
                );
              })}
            </ul>
          </>
        )}
    </div>
  );
}

const policy = new AddressPolicy();

function Outbound({ outside }: { outside: NetworkState }) {
  const host = useHost();
  const [text, setText] = useState('');
  const address = normalizeAddress(text.trim());
  const valid = address && !address.includes(':') && policy.check(address)?.canAllow;
  const problem = text.trim() && !valid ? 'A private IPv4 address is required.' : undefined;
  const server = outside.bridge?.own ?? outside.own;
  // A bridge option applies to an address across containers, not just the port that failed.
  const options = new Map<string, string>();
  for (const refusal of refusals(outside)) {
    if (refusal.reason !== 'blocked' && refusal.reason !== 'bridgeOff') continue;
    const option = optionFor(refusal);
    if (!option) continue;
    const address = option.slice('--allow '.length);
    if (parseAddress(address)) options.set(address, option);
  }
  const draft = address && valid && !options.has(address) ? address : undefined;
  if (draft) options.set(draft, `--allow ${draft}`);
  return (
    <div className={styles.group}>
      <h3>Outbound access</h3>
      <div className={styles.form}>
        <label htmlFor="bridge-ip">Private IPv4</label>
        <Field id="bridge-ip" mono value={text} problem={problem} onChange={setText} />
        {problem && <span className={settings.error} role="alert">{problem}</span>}
      </div>
      {options.size > 0 && (
        <>
          <p className={styles.detail}>Access applies to all containers after {server ? 'a server' : 'a bridge'} restart.</p>
          <ul>
            {[...options].map(([ip, option]) => (
              <li key={ip} className={styles.row}>
                {server ? 'Server option' : 'Bridge option'}
                <code>{option}</code>
                <CopyButton text={option} label={`Copy option ${ip}`} />
                {/* The host shows the restart command for refusals, or while connecting. */}
                {!server && (ip !== draft || stageOf(outside.bridge) !== 'on') && (
                  <Button look="outlined" aria-label={`Allow ${ip}`}
                    onClick={() => host.do({ action: 'bridge', on: true, option })}>
                    {outside.bridge ? 'Allow…' : 'Connect and allow…'}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
