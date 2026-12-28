import styles from './repaired.module.css';

/** What the engine notes on a volume or a container whose damaged files it has repaired. */
export const REPAIRED = 'cauldron.rescued';
const NAMES = 'cauldron.rescued.names';

const WORDS: Record<string, string> = { changes: 'Changes are missing', incomplete: 'Data is missing', missing: 'Gone', uncertain: 'May have lost a change' };

/** What was found, and everything that is known about what was lost. Whoever restores a file from elsewhere needs this list. */
export function Repaired({ labels }: { labels: Record<string, string> | null | undefined }) {
  const all = (labels?.[NAMES] ?? '').split('\n').filter(Boolean).map((line) => ({ loss: line.slice(0, line.indexOf(' ')), text: line.slice(line.indexOf(' ') + 1) }));
  const kinds = Object.keys(WORDS).map((loss) => ({ loss, lines: all.filter((line) => line.loss === loss) }));
  return (
    <div className={styles.repaired}>
      <p>{labels?.[REPAIRED]}</p>
      {kinds.filter(({ lines }) => lines.length > 0).map(({ loss, lines }) => (
        <details key={loss} open={lines.length <= 10}>
          <summary>
            {WORDS[loss]} ({lines.length})
          </summary>
          <ul>
            {lines.map(({ text }, i) => (
              <li key={i}>{loss === 'changes' ? timesOf(text) : <code>{text}</code>}</li>
            ))}
          </ul>
        </details>
      ))}
    </div>
  );
}

/** `FROM TO FILES` in words, with the times of this place. */
export function timesOf(line: string): string {
  const [from = '', to = '', files = '0'] = line.split(' ');
  const [first, last] = [from, to].map((time) => new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }));
  const when = Date.parse(from) === 0 ? `Before ${last}` : first === last ? `On ${first}` : `Between ${first} and ${last}`;
  return files === '0' ? when : files === '1' ? `${when}, maybe a new file` : `${when}, up to ${files} new files`;
}
