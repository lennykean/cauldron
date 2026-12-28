import { Fragment } from 'react';
import { Rows } from './rows.tsx';

/** Compose needs these for itself, and `Repaired` shows the others. The project and the service are elsewhere on the page. */
const KNOWN = /^(com\.docker\.compose\.|cauldron\.rescued)/;

export const ownLabels = (labels: Record<string, string> | null | undefined): [string, string][] => Object.entries(labels ?? {}).filter(([name]) => !KNOWN.test(name));

export function Labels({ labels }: { labels: [string, string][] }) {
  return (
    <Rows
      rows={labels.map(([name, value]) => [
        <code key="l">
          <Breakable text={name} />
        </code>,
        <code key="v">{value}</code>,
      ])}
    />
  );
}

/** Long names without spaces go to the next line at their dots, and not in the middle of a word. */
function Breakable({ text }: { text: string }) {
  return text.split(/(?<=[./_-])/).map((part, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {part}
    </Fragment>
  ));
}
