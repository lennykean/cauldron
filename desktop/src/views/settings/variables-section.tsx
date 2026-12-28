import { useHost } from '../../host/host.ts';
import { Button } from '../../ui/button.tsx';
import { Defaults, HomeSection, Scope } from './home-access.tsx';
import styles from './home.module.css';

export function VariablesSection() {
  const host = useHost();
  const add = <Button look="solid" icon="plus" onClick={() => host.do({ action: 'logins', task: 'add', kind: 'variable' })}>Add variable…</Button>;
  return (
    <HomeSection title="Variables" kind="variable" action={add}>
      {(items, revision) => (
        <Defaults kind="variable" revision={revision} names={items.map(item => item.name)}>
          {toggle => items.length ? items.map(item => (
            <div className={styles.row} key={item.id}>
              <div className={styles.line}>
                <code>{item.name}</code>
                <span aria-label="Hidden value">••••••</span>
                {toggle(item.name)}
                {item.canEdit ? (
                  <Button small look="outlined" aria-label={'Edit ' + item.name} onClick={() => host.do({ action: 'logins', task: 'replace', id: item.id })}>Edit…</Button>
                ) : <span>Duplicate name</span>}
                <Button small aria-label={'Remove ' + item.name} onClick={() => host.do({ action: 'logins', task: 'remove', id: item.id })}>Remove…</Button>
              </div>
              <Scope name={item.name} items={[item]} />
            </div>
          )) : <p>No variables</p>}
        </Defaults>
      )}
    </HomeSection>
  );
}
