import { useHost } from '../../host/host.ts';
import { Button } from '../../ui/button.tsx';
import styles from './example-list.module.css';

const examples = [
  { title: 'Gitea', database: 'PostgreSQL', folder: 'gitea-postgres' },
  { title: 'WordPress', database: 'MariaDB', folder: 'wordpress-mysql' },
  { title: 'pgAdmin', database: 'PostgreSQL', folder: 'postgresql-pgadmin' },
];

export function ExampleList({ onReview }: { onReview(address: string): void }) {
  const host = useHost();
  return (
    <ul className={styles.examples} aria-label="Compose examples">
      {examples.map(({ title, database, folder }) => {
        const address = `https://github.com/docker/awesome-compose/blob/master/${folder}/compose.yaml`;
        return (
          <li key={folder}>
            <strong>{title}</strong>
            <span>{database}</span>
            <a
              href={address}
              aria-label={`${title} source`}
              onClick={(event) => {
                event.preventDefault();
                host.do({ action: 'browse', address });
              }}
            >
              Source
            </a>
            <Button look="outlined" aria-label={`Review ${title}`} onClick={() => onReview(address)}>
              Review
            </Button>
          </li>
        );
      })}
    </ul>
  );
}
