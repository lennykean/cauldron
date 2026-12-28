// All lists, in the order in which they run: first what the others need.
import type { Group } from '../src/commands.ts';
import alpine from './alpine.ts';
import caddy from './caddy.ts';
import debian from './debian.ts';
import debuggers from './debuggers.ts';
import dockerCli from './docker-cli.ts';
import dotnet from './dotnet.ts';
import gcc from './gcc.ts';
import git from './git.ts';
import golang from './golang.ts';
import httpd from './httpd.ts';
import java from './java.ts';
import mariadb from './mariadb.ts';
import memcached from './memcached.ts';
import mongo from './mongo.ts';
import nginx from './nginx.ts';
import node from './node.ts';
import perl from './perl.ts';
import php from './php.ts';
import postgres from './postgres.ts';
import python from './python.ts';
import redis from './redis.ts';
import ruby from './ruby.ts';
import rust from './rust.ts';
import small from './small.ts';
import tools from './tools.ts';

/** The names are also those of the folders with the files. */
const lists: Record<string, Group[]> = {
  alpine,
  small,
  rust,
  debian,
  tools,
  python,
  perl,
  redis,
  memcached,
  mongo,
  nginx,
  httpd,
  golang,
  debuggers,
  caddy,
  postgres,
  mariadb,
  ruby,
  php,
  git,
  gcc,
  node,
  'docker-cli': dockerCli,
  java,
  dotnet,
};
export default lists;

/** What the commands in an image do, for STATUS.md. */
export const about: Record<string, string> = {
  'hello-world': 'The smallest image there is',
  'traefik-whoami': 'A web server in Go, alone in its image',
  whoami: 'The same web server, next to a client',
  alpine: 'The shell and its tools: pipes, jobs, files, archives, terminals, `vi`, networking',
  busybox: 'The same tools, a web server, and each of its programs once',
  'alpine-packages': '`apk add` and `apk del`',
  debian: 'Bash, the GNU tools, Perl, `dpkg`, `apt install`, users, limits',
  ubuntu: 'Bash, the GNU tools, Perl, `dpkg`, `apt install`, users, limits',
  tools: '`jq`, SQLite, Lua, OpenSSL, `curl`, `rsync`, `ssh`, `vim`, `less`, `tmux`, `htop`',
  python: 'Scripts, JSON, SQLite, threads, multiprocessing, asyncio, TLS, `pip`, virtual environments',
  'python-debian': 'The same as in `python`, with glibc',
  perl: 'Scripts, modules, tests',
  redis: 'All data types, Lua, transactions, snapshots, replication, 20 connections at once',
  memcached: 'Values of all sizes, expiry, many keys',
  nginx: 'Files, logs, `gzip`, a proxy, TLS, JavaScript in the server, reload, and an end that waits for the clients',
  httpd: 'Files, CGI, passwords, both kinds of workers, `ab`',
  caddy: 'Files, TLS, reload, its own tools',
  golang: '`go env`, `go fmt`, and a build that starts with nothing',
  'golang-warm': '`go build`, `go run`, `go vet` and `go test`',
  'go-programs': 'Compiled programs: goroutines, files, processes, a web server',
  'go-scratch': 'Compiled programs, alone in their image',
  'golang-debug': 'Delve, as an editor uses it: `launch`, a test, `attach`',
  debuggers: '`strace`, `gdb` and `lldb`, with threads and children',
  rust: 'Compiled programs, alone in their image',
  postgres: '`initdb` and the first start',
  'postgres-ready': 'SQL, functions, transactions, restart after a crash, `pg_dump`, `pgbench`',
  mariadb: 'The first start',
  'mariadb-ready': 'SQL, restart after a crash, `mariadb-dump`, many inserts',
  mongo: 'The first start, documents, a restart',
  ruby: 'Scripts, threads, sockets, gems, `irb`, the compiler YJIT',
  php: 'Scripts, `fork`, extensions, the built-in web server, the compiler of opcache',
  git: 'Commits, branches, merges, clones, `git daemon`, a large history',
  'gcc-alpine': 'Compiles C and C++, with libraries and `make`, and runs the result',
  'gcc-debian': 'The same as in `gcc-alpine`, with glibc',
  tcc: 'Compiles C programs and runs them at once',
  node: 'Scripts, modules, TypeScript, workers, child processes, `cluster`, HTTP, SQLite, tests, `npm`',
  'node-debian': 'The same as in `node`, with glibc',
  'docker-cli': "Docker's own command and Compose, without a server",
  java: 'Threads, virtual threads, exceptions, HTTP, processes, both collectors',
  'java-debian': 'The same as in `java`, with glibc and a later version',
  dotnet: 'Threads, tasks, exceptions, HTTP, processes, both compilers',
};

/**
 * The case that comes closest to the first useful answer of an image, and what it does. Servers start,
 * answer, and stop.
 */
export const firstAnswers: Record<string, [name: string, does: string]> = {
  'hello-world': ['entrypoint', 'Prints its text'],
  alpine: ['echo', 'Prints a line'],
  debian: ['bash', 'Bash runs a script'],
  python: ['print', 'Prints a line'],
  node: ['print', 'Prints a line'],
  perl: ['print', 'Prints a line'],
  ruby: ['print', 'Prints a line'],
  java: ['hello', 'Prints a line'],
  dotnet: ['hello', 'Prints a line'],
  whoami: ['server', 'Answers over HTTP'],
  redis: ['start', 'Answers PING'],
  memcached: ['set-and-get', 'Stores a value and gives it back'],
  nginx: ['wget', 'Serves its first page'],
  httpd: ['start', 'Serves its first page'],
  caddy: ['start', 'Serves its first page'],
  php: ['server', 'Serves its first page'],
  'postgres-ready': ['start', 'Answers a query, with an existing database'],
  postgres: ['first-start', 'Creates a database, then answers a query'],
  'mariadb-ready': ['start', 'Answers a query, with an existing database'],
  mariadb: ['first-start', 'Creates a database, then answers a query'],
  mongo: ['documents', 'Creates a database, stores documents and finds them'],
  git: ['work', 'Commits, branches and merges'],
  'gcc-alpine': ['hello', 'Compiles a C program and runs it'],
  'golang-warm': ['run', 'Compiles a Go program and runs it'],
};
