import type { ContainerSummary } from '@cauldron/api-client';

/** A program that people look into a database with. It is in the image of the database. */
export interface DatabaseConsole {
  /** `psql` */
  name: string;
  /** Starts it in the container, as the administrator and in the project's database. */
  command: string[];
}

// The user, the password and the database are in the variables of the container, or in files that these name. So
// they never leave it, and nobody has to look for them.
const VALUE = 'of() { eval "value=\\$$1 file=\\$${1}_FILE"; [ -n "$value" ] || [ ! -r "$file" ] || value=$(cat "$file"); printf %s "$value"; }';

/** Images of MariaDB know both names of a variable. */
const mysql = (program: string) => `${VALUE}
either() { value=$(of "MARIADB_$1"); [ -n "$value" ] || value=$(of "MYSQL_$1"); printf %s "$value"; }
user=root password=$(either ROOT_PASSWORD) name=$(either USER)
if [ -z "$password" ] && [ -n "$name" ]; then user=$name password=$(either PASSWORD); fi
export MYSQL_PWD="$password"
exec ${program} --user="$user" $(either DATABASE)`;

const redis = (program: string) => `[ -z "$1" ] || export REDISCLI_AUTH="$1"
exec ${program}`;

const CONSOLES: { server: RegExp; name: string; script: string }[] = [
  {
    server: /^postgres$/,
    name: 'psql',
    script: `${VALUE}
user=$(of POSTGRES_USER) name=$(of POSTGRES_DB)
export PGPASSWORD="$(of POSTGRES_PASSWORD)"
exec psql --username="\${user:-postgres}" --dbname="\${name:-\${user:-postgres}}"`,
  },
  { server: /^mysqld$/, name: 'mysql', script: mysql('mysql') },
  { server: /^(mariadbd|mysqld_safe)$/, name: 'mariadb', script: mysql('mariadb') },
  { server: /^redis-server$/, name: 'redis-cli', script: redis('redis-cli') },
  { server: /^valkey-server$/, name: 'valkey-cli', script: redis('valkey-cli') },
  {
    server: /^mongod$/,
    name: 'mongosh',
    script: `${VALUE}
user=$(of MONGO_INITDB_ROOT_USERNAME)
if [ -n "$user" ]; then set -- --username "$user" --password "$(of MONGO_INITDB_ROOT_PASSWORD)" --authenticationDatabase admin; else set --; fi
exec mongosh --quiet "$@" "\${MONGO_INITDB_DATABASE:-test}"`,
  },
];

/** What stands in front of the server in many images. */
const STARTS_OTHERS = /^(docker-entrypoint\.sh|entrypoint\.sh|tini|dumb-init|--)$/;

/**
 * Goes by the program that runs, because an image of somebody's own can have any name. In a request for a list,
 * this command is complete. The table of `docker ps` shortens it.
 */
export function consoleOf({ Command, Image }: Pick<ContainerSummary, 'Command' | 'Image'>): DatabaseConsole | undefined {
  const words = Command.split(/\s+/);
  const program = words.map((word) => word.slice(word.lastIndexOf('/') + 1)).find((word) => !STARTS_OTHERS.test(word)) ?? '';
  const found = CONSOLES.find(({ server }) => server.test(program));
  if (!found) return undefined;
  // Older images of MariaDB call the server `mysqld`.
  const { name, script } = program === 'mysqld' && /mariadb/.test(Image) ? CONSOLES.find(({ name }) => name === 'mariadb')! : found;
  const password = words[words.indexOf('--requirepass') + 1];
  return { name, command: ['sh', '-c', script, name, ...(words.includes('--requirepass') && password ? [password] : [])] };
}
