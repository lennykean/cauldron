// The lines right below the field: what Enter would do, and then how far it is.

import type { Suggestion } from '@cauldron/shared';
import type { Attempt } from '../../model/attempt.ts';
import { Button } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { Icon, type IconName } from '../../ui/icon.tsx';
import { Spinner } from '../../ui/progress.tsx';
import styles from './containers.module.css';
import type { NewEnvironment } from './customize.tsx';
import { Bar } from './row.tsx';

const icons: Record<string, IconName> = { 'repo-clone': 'clone', files: 'read', 'folder-opened': 'files', folder: 'folder', 'new-file': 'create', play: 'start', settings: 'settings', search: 'search', terminal: 'terminal' };

export const suggestionId = (index: number): string => `suggestion-${index}`;

interface SuggestionListProps {
  suggestions: Suggestion[];
  /** What to type instead, if nothing fits. */
  hint: string | undefined;
  chosen: string | undefined;
  onTake(suggestion: Suggestion, apart: boolean): void;
  onCustomize(wish: NewEnvironment, apart: boolean): void;
}

export function SuggestionList({ suggestions, hint, chosen, onTake, onCustomize }: SuggestionListProps) {
  if (suggestions.length === 0) return hint ? <p className={styles.hint}>{hint}</p> : null;
  return (
    <div className={styles.suggestions}>
      <div role="listbox" aria-label="Suggestions">
        {suggestions.map((suggestion, i) => (
          <div
            key={i}
            role="option"
            style={{ gridRow: i + 1 }}
            id={suggestionId(i)}
            aria-selected={suggestionId(i) === chosen}
            className={styles.offer}
            // The field keeps the cursor.
            onMouseDown={(event) => event.preventDefault()}
            onClick={({ metaKey, ctrlKey }) => onTake(suggestion, metaKey || ctrlKey)}
          >
            <Icon name={icons[suggestion.icon] ?? 'plus'} />
            <strong data-cut>{suggestion.title}</strong>
            <span data-cut>{suggestion.about}</span>
            {suggestionId(i) === chosen && <kbd>↵</kbd>}
          </div>
        ))}
      </div>
      {suggestions.map(({ wish }, i) => (wish.does === 'create' || wish.does === 'chooseFolder') && (
        <Button key={i} small style={{ gridRow: i + 1 }} aria-describedby={suggestionId(i)}
          onClick={({ metaKey, ctrlKey }) => onCustomize(wish, metaKey || ctrlKey)}>
          Customize…
        </Button>
      ))}
    </div>
  );
}

/** `Cloning github.com/acme/shop`, with a bar as soon as somebody knows how far it is. */
export function Working({ text, part, onCancel }: Pick<Attempt, 'text' | 'part'> & { onCancel?(): void }) {
  return (
    <div className={classes(styles.offer, styles.working)} role="status">
      <Spinner />
      <strong data-cut>{text}</strong>
      <span className={styles.part}>
        {part !== undefined && (
          <>
            <Bar parts={[{ size: 1, done: part }]} className={styles.bar} /> {Math.floor(part * 100)}%
          </>
        )}
      </span>
      {onCancel && (
        <Button small onClick={onCancel}>
          Cancel
        </Button>
      )}
    </div>
  );
}
