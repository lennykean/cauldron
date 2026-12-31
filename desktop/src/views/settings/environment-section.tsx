import { useEffect, useMemo, useRef, useState } from 'react';
import { useHost } from '../../host/host.ts';
import { useRecorder } from '../../model/engine.ts';
import { browserExtensionChecks, storageUsage } from '../../model/environment.ts';
import { plural } from '../../model/format.ts';
import { useCell } from '../../model/use-cell.ts';
import type { EnvironmentSettingsAnswer, EnvironmentSettingsData } from '../../protocol.ts';
import { Button } from '../../ui/button.tsx';
import styles from './environment.module.css';

const intervals = Array.from({ length: 60 }, (_, index) => index + 1);

export function EnvironmentSection() {
  const host = useHost();
  const recorder = useRecorder();
  const supported = useCell(recorder.supported);
  const picture = useCell(recorder.calm);
  const checks = useMemo(() => browserExtensionChecks((about) => host.ask('browserExtension', about)), [host]);
  const { status: extension, downloading } = useCell(checks.state);
  const [answer, setAnswer] = useState<EnvironmentSettingsAnswer>();
  const [pending, setPending] = useState<Partial<EnvironmentSettingsData>>({});
  const [saveError, setSaveError] = useState<{ message: string }>();
  const writes = useRef(new Map<keyof EnvironmentSettingsData, object>());
  const storage = storageUsage(supported ? picture?.machine.space : undefined, answer?.saveEverything === true);

  useEffect(() => {
    let request = 0;
    const refresh = async () => {
      if (document.hidden) return;
      const id = ++request;
      // An optional archive on a slow server must not delay the other settings.
      void checks.refresh();
      const next = await host.ask('environmentSettings', {}).catch(() => undefined);
      if (id !== request) return;
      setAnswer((current) => {
        if (!next) return { saveEverything: false, error: 'Environment settings unreadable.' };
        if (next.checkpoints && current?.checkpoints && next.checkpoints.version < current.checkpoints.version) return current;
        return next;
      });
    };
    void refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      request++;
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [host, checks]);

  async function save<K extends keyof EnvironmentSettingsData>(key: K, value: EnvironmentSettingsData[K]) {
    const patch = { [key]: value };
    writes.current.set(key, patch);
    setPending((current) => ({ ...current, ...patch }));
    const result = await host.ask('updateEnvironmentSettings', patch).catch(() => undefined);
    if (result?.ok) {
      setAnswer((current) => current?.checkpoints && result.version >= current.checkpoints.version
        ? { ...current, checkpoints: result } : current);
    }
    if (writes.current.get(key) !== patch) return;
    writes.current.delete(key);
    setPending((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    // A concurrent success must not clear a failure that arrived after this edit started.
    if (result?.ok) setSaveError((current) => current === saveError ? undefined : current);
    else setSaveError({ message: result?.error ?? 'Save failed.' });
  }

  const settings = answer?.checkpoints && { ...answer.checkpoints.settings, ...pending };
  const error = answer?.error ?? saveError?.message;
  return (
    <section className={styles.section} aria-labelledby="settings-heading-environment">
      <h2 id="settings-heading-environment">Storage and startup</h2>
      <dl className={styles.values}>
        <dt>Storage</dt>
        <dd>{storage?.amount ?? (supported && !picture ? 'Loading…' : 'Unavailable')}</dd>
      </dl>
      {storage && (
        <div className={styles.actions}>
          <Button look="outlined" onClick={() => host.do({ action: 'open', view: 'space', params: {} })}>Manage storage</Button>
          {storage.backup && <Button look="outlined" onClick={() => host.do({ action: 'save-everything' })}>Backup and restore…</Button>}
        </div>
      )}
      {settings && (
        <>
          <label className={styles.setting}>
            <input type="checkbox" checked={settings.automaticCheckpoints} onChange={(e) => void save('automaticCheckpoints', e.target.checked)} />
            Automatic checkpoints
          </label>
          {settings.automaticCheckpoints && (
            <label className={styles.setting}>
              Every
              <select value={settings.checkpointIntervalMinutes} onChange={(e) => void save('checkpointIntervalMinutes', Number(e.target.value))}>
                {intervals.map((minutes) => <option key={minutes} value={minutes}>{plural(minutes, 'minute')}</option>)}
              </select>
            </label>
          )}
          <label className={styles.setting}>
            <input type="checkbox" checked={settings.resumeOnStartup} onChange={(e) => void save('resumeOnStartup', e.target.checked)} />
            Resume on startup
          </label>
        </>
      )}
      {error && <span className={styles.error} role="alert">{error}</span>}
      {extension && (
        <>
          <div className={styles.actions}>
            <h3 className={styles.extension}>Browser extension</h3>
            <span role="status">{extension === 'detected' ? 'Detected' : 'Not detected'}</span>
            {extension === 'available' && (
              <Button look="outlined" disabled={downloading} onClick={() => void checks.download()}>Download ZIP</Button>
            )}
            {extension === 'unavailable' && <span className={styles.error} role="status">Download unavailable</span>}
          </div>
          {extension !== 'detected' && (
            <ol className={styles.steps}>
              <li>Extract ZIP</li>
              <li>Open <code>chrome://extensions</code> or <code>brave://extensions</code></li>
              <li>Enable <strong>Developer mode</strong></li>
              <li><strong>Load unpacked</strong> → folder containing <code>manifest.json</code></li>
              <li>Reload Cauldron</li>
            </ol>
          )}
        </>
      )}
    </section>
  );
}
