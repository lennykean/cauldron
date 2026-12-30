import { useState, type ReactNode } from 'react';
import { useHost } from '../../host/host.ts';
import { bytes, when } from '../../model/format.ts';
import { wayBack, type Row, type RowIcon, type UsedRow } from '../../model/space.ts';
import { Button } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { Check } from '../../ui/field.tsx';
import { Icon, type IconName } from '../../ui/icon.tsx';
import styles from './space.module.css';
import type { Inside } from './use-kept.ts';

/** The icon says it for whoever sees it. */
const KINDS: Record<RowIcon, string> = { image: 'Image', volume: 'Volume', container: 'Container', build: 'Build cache', programs: 'Cache', project: 'Environment', home: 'Cauldron' };

const Kind = ({ icon }: { icon: RowIcon }) => (
  <span role="gridcell" className={styles.kind} aria-label={KINDS[icon]} data-tip={KINDS[icon]}>
    <Icon name={ICONS[icon]} />
  </span>
);

const ICONS: Record<RowIcon, IconName> = { image: 'image', volume: 'volume', container: 'container', build: 'build', programs: 'settings', project: 'project', home: 'home' };

/** So many fit into a window together with the other groups. */
const FIRST_ROWS = 9;
/** Nobody wants to press a button for one or two more. */
const FEW = 2;

interface GroupProps<R extends Row> {
  title: string;
  rows: R[];
  isTicked?(row: R): boolean;
  onTick?(on: boolean): void;
  children(row: R): ReactNode;
}

export function Group<R extends Row>({ title, rows, isTicked, onTick, children }: GroupProps<R>) {
  const [showsAll, setShowsAll] = useState(false);
  if (rows.length === 0) return null;
  const shown = showsAll || rows.length <= FIRST_ROWS + FEW ? rows : rows.slice(0, FIRST_ROWS);
  const rest = rows.slice(shown.length);
  const ticked = isTicked ? rows.filter(isTicked).length : 0;
  return (
    <>
      <div className={styles.head} role="row">
        {onTick ? <Check aria-label={title} checked={ticked === rows.length} mixed={ticked > 0 && ticked < rows.length} onChange={onTick} /> : <i />}
        <h2>{title}</h2>
        <strong>{bytes(sizeOf(rows))}</strong>
      </div>
      {shown.map(children)}
      {rest.length > 0 && (
        <BelowRow>
          <Button link onClick={() => setShowsAll(true)}>
            Show {rest.length} More
          </Button>{' '}
          {bytes(sizeOf(rest))}
        </BelowRow>
      )}
    </>
  );
}

export const BelowRow = ({ isAlone, children }: { isAlone?: boolean; children: ReactNode }) => <div className={classes(styles.below, isAlone && styles.alone)}>{children}</div>;

interface LooseRowProps {
  id: string;
  row: Row;
  isAt: boolean;
  isGoing: boolean;
  isTicked: boolean;
  onTick(on: boolean): void;
  onChoose(): void;
  /** What somebody would find in it. */
  inside: Inside | undefined;
  onLook: (() => void) | undefined;
}

export function LooseRow({ id, row, isAt, isGoing, isTicked, onTick, onChoose, inside, onLook }: LooseRowProps) {
  const { name, icon, lastUsed, returns } = row;
  const about = [row.about, inside?.text].filter(Boolean).join(' · ');
  return (
      <div id={id} data-row={id} role="row" className={styles.row} data-at={isAt ? '' : undefined} data-going={isGoing ? '' : undefined} aria-selected={isTicked} onClick={onChoose}>
        {isGoing ? <i className={styles.dot} /> : <Check aria-label={name} checked={isTicked} onChange={onTick} />}
        <Kind icon={icon} />
        <span role="gridcell" className={styles.name} data-tip={row.things.length === 1 ? row.things[0]!.id || undefined : undefined}>
          {name}
        </span>
        <span role="gridcell" data-tip={[about, inside?.changed, wayBack(row)].filter(Boolean).join('\n')}>
          {about}
        </span>
        <LastUsed at={lastUsed} />
        <span role="gridcell">
          {onLook && returns === 'never' && (
            <Button link aria-label={`Browse ${name}`} onClick={onLook}>
              Browse
            </Button>
          )}
        </span>
        <Size row={row} />
      </div>
  );
}

const LastUsed = ({ at }: { at: Row['lastUsed'] }) => (
  <span role="gridcell" data-unknown={at === null ? '' : undefined}>
    {at === null ? 'unknown' : at === 'now' ? 'now' : when(at)}
  </span>
);

const Size = ({ row: { size, isCounting } }: { row: Row }) => (
  <span role="gridcell" className={styles.size}>
    {isCounting && size === 0 ? 'counting' : bytes(size)}
  </span>
);

interface UsedRowProps {
  id: string;
  row: UsedRow;
  isAt: boolean;
  isOpen: boolean;
  isGoing: boolean;
  onFold(): void;
  onRemove: (() => void) | undefined;
}

export function UsedRowLines({ id, row, isAt, isOpen, isGoing, onFold, onRemove }: UsedRowProps) {
  const host = useHost();
  const { kind, name, about, icon, lastUsed, parts } = row;
  return (
    <>
      <div
        id={id}
        data-row={id}
        role="row"
        aria-expanded={isOpen}
        className={styles.row}
        data-at={isAt ? '' : undefined}
        data-going={isGoing ? '' : undefined}
        onClick={({ target }) => (target as Element).closest('button') || onFold()}
      >
        {isGoing ? <i className={styles.dot} /> : <Icon name={isOpen ? 'down' : 'right'} />}
        <Kind icon={icon} />
        <span role="gridcell" className={styles.name}>
          {name}
        </span>
        <span role="gridcell">{about}</span>
        <LastUsed at={lastUsed} />
        <span role="gridcell">
          {kind === 'own' ? (
            <Button link aria-label="Browse the home folder" tip="Home folder, ~" onClick={() => host.do({ action: 'files', home: true })}>
              Browse
            </Button>
          ) : (
            onRemove && (
              <Button link aria-label={`Remove ${name}…`} onClick={onRemove}>
                Remove…
              </Button>
            )
          )}
        </span>
        <Size row={row} />
      </div>
      {isOpen &&
        parts.map((part, i) => (
          <div key={i} role="row" className={classes(styles.row, styles.part)}>
            <i />
            <Kind icon={part.icon} />
            <span role="gridcell">{part.name}</span>
            <span role="gridcell">{part.about}</span>
            <span />
            <span />
            <span role="gridcell" className={styles.size}>
              {part.size === null ? 'shared' : bytes(part.size)}
            </span>
          </div>
        ))}
    </>
  );
}

const sizeOf = (rows: readonly Row[]): number => rows.reduce((sum, { size }) => sum + size, 0);
