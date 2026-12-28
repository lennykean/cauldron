import { attachList } from '@cauldron/shared';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { plural } from '../model/format.ts';
import { classes } from './classes.ts';
import { Check } from './field.tsx';
import { Icon } from './icon.tsx';
import { showMenu, type MenuEntry } from './menu.tsx';
import styles from './table.module.css';

export interface Column<Row> {
  id: string;
  label: string;
  /** A track of a CSS grid. A fixed width keeps the columns in place while numbers change. */
  width: string;
  right?: boolean;
  /** `ordered` says that the user has sorted the rows by a column. */
  cell(row: Row, ordered: boolean): ReactNode;
  /** Without it, one cannot sort by this column. */
  sort?(row: Row): string | number;
}

interface TableProps<Row> {
  label: string;
  rows: Row[];
  columns: Column<Row>[];
  idOf(row: Row): string;
  onOpen?(row: Row): void;
  /** In front of the row. */
  mark?(row: Row): ReactNode;
  /** The buttons at the end of a row, which show up under the pointer. */
  actions?(row: Row): ReactNode;
  menu?(row: Row): MenuEntry[];
  /** Rows with the same group are together, below what `group` returns for it. */
  groupOf?(row: Row): string;
  group?(id: string, rows: Row[]): ReactNode;
  /** Buttons for all selected rows. */
  bulk?(rows: Row[], done: () => void): ReactNode;
  /** What one row is, for `3 images selected`. */
  noun: string;
  /** For narrow places: the buttons of a row get no column of their own. */
  tight?: boolean;
}

export function Table<Row>({ label, rows, columns, idOf, onOpen, mark, actions, menu, groupOf, group, bulk, noun, tight }: TableProps<Row>) {
  const [order, setOrder] = useState<{ id: string; down: boolean }>();
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const lastChosen = useRef<string>(undefined);

  const sorted = useMemo(() => sortRows(rows, columns, order), [rows, columns, order]);
  const groups = useMemo(() => Map.groupBy(sorted, (row) => groupOf?.(row) ?? ''), [sorted, groupOf]);
  const shown = useMemo(() => [...groups.values()].flat(), [groups]);
  const picked = shown.filter((row) => chosen.has(idOf(row)));

  const pick = (id: string, on: boolean, range: boolean) => {
    const next = new Set(picked.map(idOf));
    const ids = shown.map(idOf);
    const from = range && lastChosen.current ? ids.indexOf(lastChosen.current) : -1;
    const to = ids.indexOf(id);
    for (const each of from < 0 ? [id] : ids.slice(Math.min(from, to), Math.max(from, to) + 1)) on ? next.add(each) : next.delete(each);
    lastChosen.current = id;
    setChosen(next);
  };

  const onKeyDown = (event: React.KeyboardEvent, row: Row) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter') onOpen?.(row);
    else if (event.key === 'x' && bulk) pick(idOf(row), !chosen.has(idOf(row)), event.shiftKey);
    else if (event.key === 'Escape' && picked.length) setChosen(new Set());
    else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) menu && showMenu(menu(row), event.currentTarget);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };

  const tracks = [mark || bulk ? '36px' : '16px', ...columns.map(({ width }) => width), actions && !tight ? 'auto' : '0'].join(' ');
  return (
    <div role="table" aria-label={label} ref={attachTable} className={classes(styles.table, picked.length > 0 && styles.picking, tight && styles.tight)} style={{ gridTemplateColumns: tracks }}>
      <div role="row" className={styles.head}>
        {picked.length > 0 && bulk ? (
          <div className={styles.bulk}>
            <Check aria-label="Select all" checked={picked.length === shown.length} mixed={picked.length < shown.length} onChange={(on) => setChosen(new Set(on ? shown.map(idOf) : []))} />
            <span>{plural(picked.length, noun)} selected</span>
            {bulk(picked, () => setChosen(new Set()))}
          </div>
        ) : (
          <>
            <span />
            {columns.map((column) => (
              <div key={column.id} role="columnheader" aria-sort={order?.id === column.id ? (order.down ? 'descending' : 'ascending') : undefined} className={classes(styles.cell, column.right && styles.right)}>
                {column.sort ? (
                  <button type="button" className={classes(styles.sort, order?.id === column.id && styles.sorted)} onClick={() => setOrder((now) => nextOrder(now, column.id, !!column.right))}>
                    {column.label}
                    <Icon name={order?.id === column.id ? (order.down ? 'down' : 'up') : column.right ? 'down' : 'up'} size={12} />
                  </button>
                ) : (
                  column.label
                )}
              </div>
            ))}
            <span />
          </>
        )}
      </div>
      {[...groups].map(([id, members]) => [
        group && (
          <div key={`group ${id}`} className={styles.group}>
            <div>{group(id, members)}</div>
          </div>
        ),
        ...members.map((row) => {
          const rowId = idOf(row);
          return (
            <div
              key={rowId}
              role="row"
              data-row={rowId}
              aria-selected={bulk ? chosen.has(rowId) : undefined}
              className={classes(styles.row, chosen.has(rowId) && styles.selected)}
              onKeyDown={(event) => onKeyDown(event, row)}
              onClick={(event) => {
                if ((event.target as Element).closest('button, a, label, input')) return;
                if (bulk && (event.metaKey || event.ctrlKey || event.shiftKey)) pick(rowId, !chosen.has(rowId), event.shiftKey);
                else if (getSelection()?.isCollapsed !== false) onOpen?.(row);
              }}
              onContextMenu={(event) => {
                if (!menu) return;
                event.preventDefault();
                showMenu(menu(row), { x: event.clientX, y: event.clientY });
              }}
            >
              <div className={styles.pick} role="presentation">
                <span>{mark?.(row)}</span>
                {bulk && <Check aria-label="Select" checked={chosen.has(rowId)} onChange={(on) => pick(rowId, on, false)} />}
              </div>
              {columns.map((column) => (
                <div key={column.id} role="cell" className={classes(styles.cell, column.right && styles.right)}>
                  {column.cell(row, !!order)}
                </div>
              ))}
              <div className={styles.actions}>{actions?.(row)}</div>
            </div>
          );
        }),
      ])}
    </div>
  );
}

const attachTable = (element: HTMLElement | null) => attachList(element, { vimKeys: true });

/** Numbers begin with the biggest and names with A. A third click goes back to the order of the rows. */
function nextOrder(now: { id: string; down: boolean } | undefined, id: string, numbers: boolean) {
  if (now?.id !== id) return { id, down: numbers };
  return now.down === numbers ? { id, down: !numbers } : undefined;
}

function sortRows<Row>(rows: Row[], columns: Column<Row>[], order: { id: string; down: boolean } | undefined): Row[] {
  const by = columns.find(({ id }) => id === order?.id)?.sort;
  if (!by || !order) return rows;
  const compare = (a: string | number, b: string | number) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'en', { numeric: true }));
  return rows.toSorted((a, b) => compare(by(a), by(b)) * (order.down ? -1 : 1));
}
