import { useEffect, useId, useState } from 'react';
import { nameIn } from '../../../../extension/container-tools/src/readers.ts';
import { useHost } from '../../host/host.ts';
import { useEngine } from '../../model/engine.ts';
import { HOME, PROGRAMS } from '../../model/secrets.ts';
import { Button } from '../../ui/button.tsx';
import { HomeSection, Scope, useDefaults } from './home-access.tsx';
import { bindingPath, bindingPaths, bindingStatus, bindingType, covers, createBinding, type Item } from './home-data.ts';
import styles from './home.module.css';
import settings from './settings.module.css';

export function BindingsSection() {
  const host = useHost();
  const home = <Button icon="home" look="outlined" onClick={() => host.do({ action: 'files', home: true })}>Cauldron Home</Button>;
  return (
    <HomeSection title="Default bind mounts" kind="file" action={home}>
      {(items, revision) => <Bindings items={items} revision={revision} />}
    </HomeSection>
  );
}

function Bindings({ items, revision }: { items: Item[]; revision: number }) {
  const paths = bindingPaths(items);
  const { phase, enabled, save, error } = useDefaults('file', paths, revision);
  const [editing, setEditing] = useState<string>();
  const [draft, setDraft] = useState('');
  const suggestions = useId();
  const busy = phase === 'saving';
  const edit = (path: string) => {
    setEditing(path);
    setDraft(nameIn(path));
  };
  const other = items.filter(item => !enabled.includes(item.name) && (item.name === HOME || bindingPath(item.name))
    && (item.grants.length || !item.isSecret));
  const adding = editing !== undefined && !enabled.includes(editing);
  const path = bindingPath(draft);
  const invalid = !draft ? '' : !path ? 'Invalid Home path.' : path !== editing && enabled.includes(path) ? 'Duplicate bind mount.' : '';
  const submit = async () => {
    if (!path || invalid || busy) return;
    const next = adding ? [...enabled, path] : enabled.map(name => name === editing ? path : name);
    if (await save(next)) setEditing(undefined);
  };
  const editor = (
    <form onSubmit={event => { event.preventDefault(); void submit(); }}
      onKeyDown={event => { if (event.key === 'Escape' && !busy) setEditing(undefined); }}>
      <label className={settings.formField}>
        <span>Home path</span>
        <input autoFocus required className={settings.textInput + ' ' + settings.monoInput} placeholder="~/.config/gh"
          spellCheck={false} autoComplete="off" list={suggestions} value={draft} disabled={busy}
          aria-invalid={!!invalid} onChange={event => setDraft(event.target.value)} />
      </label>
      <datalist id={suggestions}>
        {paths.filter(name => !enabled.includes(name)).map(name => <option key={name} value={nameIn(name)} />)}
      </datalist>
      {invalid && <span role="alert">{invalid}</span>}
      {error && <span role="alert">{error}</span>}
      <div className={settings.formActions}>
        <Button type="submit" look="solid" disabled={busy || !path || !!invalid}>Save</Button>
        <Button look="outlined" disabled={busy} onClick={() => setEditing(undefined)}>Cancel</Button>
      </div>
    </form>
  );
  if (phase === 'failed') return <p role="alert">Cannot load defaults.</p>;
  if (phase === 'loading') return <span role="status">Loading…</span>;
  const disabled = busy || editing !== undefined;
  return (
    <>
      <div className={styles.line}>
        <Button look="solid" icon="plus" disabled={disabled} onClick={() => edit('')}>Add bind mount…</Button>
        {enabled.length > 0 && <Button link disabled={disabled} onClick={() => void save([])}>Clear defaults</Button>}
        {paths.some(name => !enabled.includes(name)) && (
          <Button link disabled={disabled} onClick={() => void save(bindingPaths(items, enabled))}>Add defaults</Button>
        )}
        {busy && <span role="status">Saving…</span>}
        {error && editing === undefined && <span role="alert">{error}</span>}
      </div>
      {adding && <div className={styles.row}>{editor}</div>}
      {!enabled.length && editing === undefined && <p>No bind mounts</p>}
      {enabled.map(name => (
        <div key={name} className={styles.row}>
          {editing === name ? editor : (
            <div className={styles.line}>
              <code>{nameIn(name)}</code>
              {PROGRAMS[name] && <span>{PROGRAMS[name]}</span>}
              <Status path={name} revision={revision} />
              <Button small look="outlined" aria-label={'Edit ' + nameIn(name)} disabled={disabled} onClick={() => edit(name)}>Edit…</Button>
              <Button small aria-label={'Remove bind mount ' + nameIn(name)} disabled={disabled}
                onClick={() => void save(enabled.filter(entry => entry !== name))}>Remove</Button>
            </div>
          )}
          {editing !== name && <Scope name={name} items={items.filter(item => covers(item, name))} />}
        </div>
      ))}
      {other.length > 0 && (
        <div className={styles.requests}>
          <h3>Other access</h3>
          {other.map(item => (
            <div key={item.id} className={styles.row}>
              <div className={styles.line}>
                <code>{nameIn(item.name)}</code>
                {item.name !== HOME && <Button small look="outlined" disabled={disabled} aria-label={'Add ' + nameIn(item.name)}
                  onClick={() => void save([...enabled, item.name])}>Add</Button>}
              </div>
              <Scope name={item.name} items={[item]} />
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function Status({ path, revision }: { path: string; revision: number }) {
  const { cauldron } = useEngine();
  const [status, setStatus] = useState<string>();
  const [error, setError] = useState('');
  useEffect(() => {
    const stopped = new AbortController();
    const { signal } = stopped;
    void bindingStatus(cauldron, path, signal).then(
      result => { if (!signal.aborted) setStatus(result); },
      () => { if (!signal.aborted) setStatus('Unavailable'); },
    );
    return () => stopped.abort();
  }, [cauldron, path, revision]);

  const create = async (type: 'File' | 'Folder') => {
    setError('');
    setStatus('Creating…');
    try {
      await createBinding(cauldron, path, type, new AbortController().signal);
      setStatus(type);
    } catch {
      setStatus('Missing');
      setError('Cannot create ' + type.toLowerCase() + '.');
    }
  };
  if (status !== 'Missing') return <span>{status ?? '…'}</span>;
  const known = bindingType(path);
  return (
    <>
      {known !== 'Folder' && <Button small look="outlined" aria-label={'Create file ' + nameIn(path)} onClick={() => void create('File')}>Create file</Button>}
      {known !== 'File' && <Button small look="outlined" aria-label={'Create folder ' + nameIn(path)} onClick={() => void create('Folder')}>Create folder</Button>}
      {error && <span role="alert">{error}</span>}
    </>
  );
}
