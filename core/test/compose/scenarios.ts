/** Our own scenarios, about what Docker Compose's own tests do not show. */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PROJECT, type Scenario, type Step } from './go-tests.ts';

interface Own {
  files: Record<string, string>;
  env?: Record<string, string>;
  steps: (string | Partial<Step>)[];
}

/** Splits a command line. Double quotes hold words together. */
const words = (line: string) => [...line.matchAll(/"([^"]*)"|(\S+)/g)].map(([, quoted, word]) => quoted ?? word!);

/** The other program does this. */
const swapped = (line: string): Partial<Step> => ({ args: words(line), isSwapped: true });

const SHELL = 'image: alpine:3.20';
/** Ends at once when somebody stops it. */
const WAIT = `init: true, command: sleep 1000`;

const all: Record<string, Own> = {
  'many options': {
    files: {
      'compose.yaml': `
x-common: &common
  ${SHELL}
  init: true
  command: ["sleep", "1000"]
services:
  one:
    <<: *common
    hostname: first
    domainname: example.com
    user: "1000:1000"
    working_dir: /tmp
    environment: { A: "1", B: two, C: }
    env_file: more.env
    labels: { a.b: c, empty: "" }
    ports: ["8080:80", "127.0.0.1:8081:81/udp", "9000-9002:9000-9002", "53"]
    expose: ["1234", "2000-2002/udp"]
    volumes:
      - data:/data
      - /anonymous
      - ./files:/files:ro
      - type: tmpfs
        target: /tmp/more
        tmpfs: { size: 1000000, mode: 0700 }
      - { type: volume, source: data, target: /again, volume: { nocopy: true } }
    tmpfs: [/run, "/scratch:size=64m"]
    extra_hosts: ["host.example:10.0.0.1", "docker.internal=host-gateway"]
    dns: [1.1.1.1]
    dns_search: [example.com]
    dns_opt: [ndots:2]
    cap_add: [NET_ADMIN]
    cap_drop: [CHOWN]
    security_opt: [no-new-privileges:true]
    sysctls: { net.ipv4.ip_unprivileged_port_start: 0 }
    ulimits: { nofile: { soft: 1000, hard: 2000 }, nproc: 500 }
    shm_size: 32mb
    stop_signal: SIGINT
    stop_grace_period: 3s
    read_only: true
    tty: true
    stdin_open: true
    pids_limit: 100
    mem_limit: 64m
    mem_reservation: 32m
    memswap_limit: 128m
    cpus: 0.5
    cpu_shares: 512
    oom_score_adj: 100
    logging: { driver: json-file, options: { max-size: 1m } }
    networks:
      front: { aliases: [first.front] }
      back: { ipv4_address: 172.31.250.10, priority: 100 }
    restart: on-failure:3
    healthcheck: { test: "true", interval: 5s, timeout: 2s, retries: 4, start_period: 1s }
  two:
    <<: *common
    network_mode: none
    pid: host
    deploy:
      replicas: 2
      resources:
        limits: { cpus: "0.25", memory: 32M, pids: 50 }
        reservations: { memory: 16M }
      restart_policy: { condition: on-failure, max_attempts: 5 }
  three:
    <<: *common
    network_mode: service:one
    depends_on:
      one: { condition: service_healthy, restart: true }
    entrypoint: ["/bin/sh", "-c"]
    command: ["exec sleep 1000"]
    annotations: { note: text }
    group_add: ["100"]
    configs:
      - from_text
      - { source: from_file, target: /etc/file, uid: "1000", mode: 0400 }
    secrets: [from_env]
configs:
  from_text: { content: "text \${VALUE:-default}\\n" }
  from_file: { file: ./files/a.txt }
secrets:
  from_env: { environment: VALUE }
networks:
  front: { labels: { side: front }, driver_opts: { com.docker.network.bridge.enable_icc: "true" } }
  back:
    internal: true
    ipam: { config: [{ subnet: 172.31.250.0/24, gateway: 172.31.250.1 }] }
volumes:
  data: { labels: { keep: "yes" } }
`,
      'more.env': 'FROM_FILE=file ${VALUE:-default}\nB=file\n',
      'files/a.txt': 'a\n',
    },
    env: { VALUE: 'old' },
    steps: ['up -d', 'up -d', { args: ['up', '-d'], env: { VALUE: 'new' } }, 'stop', 'start', 'restart one', 'pause', 'unpause', 'rm -s -f two', 'up -d', 'down', 'up --no-start', 'down -v'],
  },

  'scaling and orphans': {
    files: { 'compose.yaml': `services: { a: { ${SHELL}, ${WAIT} }, b: { ${SHELL}, ${WAIT} } }` },
    steps: [
      'up -d --scale a=3',
      'up -d --no-recreate',
      'scale a=2 b=2',
      { args: ['up', '-d'], files: { 'compose.yaml': `services: { a: { ${SHELL}, ${WAIT}, labels: [new=1] } }` } },
      'up -d --remove-orphans',
      'up -d --force-recreate',
      'kill -s SIGKILL a',
      'rm -f',
      'create',
      'down --remove-orphans',
    ],
  },

  'files change': {
    files: {
      'compose.yaml': `
services:
  web:
    ${SHELL}
    init: true
    command: sleep 1000
    networks: [net]
    volumes: ["data:/data", "/anonymous"]
networks: { net: {} }
volumes: { data: {} }
`,
    },
    steps: [
      'up -d',
      {
        args: ['up', '-d', '--yes'],
        files: {
          'compose.yaml': `
services:
  web:
    ${SHELL}
    init: true
    command: sleep 1001
    networks: { net: { aliases: [other] }, more: {} }
    volumes: ["data:/data", "/anonymous"]
networks: { net: { labels: [new=1] }, more: {} }
volumes: { data: {} }
`,
        },
      },
      {
        // Together with the network, Docker Compose fails here.
        args: ['up', '-d', '--yes'],
        files: {
          'compose.yaml': `
services: { web: { ${SHELL}, ${WAIT}, volumes: ["data:/data", "/anonymous"] } }
volumes: { data: { labels: [new=1] } }
`,
        },
      },
      'up -d -V',
      'down -v',
    ],
  },

  'other files': {
    files: {
      'a.yaml': `services: { web: { ${SHELL}, ${WAIT}, ports: ["80"], environment: { A: 1 } } }`,
      'b.yaml': `services: { web: { ports: !override ["81"], environment: { A: !reset null, B: 2 } }, more: { extends: { file: a.yaml, service: web } } }`,
      '.env': 'COMPOSE_FILE=a.yaml:b.yaml\n',
    },
    steps: ['up -d', 'down'],
  },

  'one after the other': {
    files: {
      'compose.yaml': `
services:
  migrate: { ${SHELL}, command: "true" }
  db: { ${SHELL}, ${WAIT}, healthcheck: { test: "true", interval: 1s } }
  web:
    ${SHELL}
    init: true
    command: sleep 1000
    depends_on:
      migrate: { condition: service_completed_successfully }
      db: { condition: service_healthy }
`,
    },
    steps: ['up -d', 'stop db', 'start web', 'up -d --wait', 'stop', 'down'],
  },

  'something fails': {
    files: {
      'compose.yaml': `
services:
  broken: { ${SHELL}, command: "false" }
  after: { ${SHELL}, ${WAIT}, depends_on: { broken: { condition: service_completed_successfully } } }
  optional: { ${SHELL}, ${WAIT}, depends_on: { broken: { condition: service_completed_successfully, required: false } } }
  secret: { ${SHELL}, ${WAIT}, secrets: [missing] }
secrets: { missing: { environment: MISSING } }
`,
    },
    steps: ['up -d after', 'up -d optional', 'start after', 'up -d secret', 'down'],
  },

  'both in turn': {
    files: {
      'settings.ini': '[main]',
      'compose.yaml': `
services:
  web:
    ${SHELL}
    ${WAIT.replace(', ', '\n    ')}
    ports: ["80"]
    environment: { A: "1" }
    networks: { front: { aliases: [site] }, back: }
    volumes: ["data:/data", "./settings.ini:/etc/settings.ini:ro", "/anonymous"]
    configs: [{ source: inline, target: /etc/inline }]
    depends_on: { db: { condition: service_healthy } }
  db:
    ${SHELL}
    ${WAIT.replace(', ', '\n    ')}
    networks: [back]
    healthcheck: { test: "true", interval: 1s }
    deploy: { resources: { limits: { memory: 64M } } }
  side:
    ${SHELL}
    ${WAIT.replace(', ', '\n    ')}
    network_mode: service:db
networks: { front: { labels: { a: b } }, back: { internal: true } }
volumes: { data: { labels: { a: b } } }
configs: { inline: { content: text } }
`,
    },
    steps: ['up -d', swapped('up -d'), 'stop', swapped('start'), swapped('up -d --scale web=2'), 'up -d --scale web=2', swapped('restart web'), swapped('up -d --force-recreate db'), 'up -d --scale web=2', swapped('down -v')],
  },

  builds: {
    files: {
      'web/Dockerfile': 'FROM base\nARG A=default\nARG FROM_SHELL\nARG B=default\nRUN echo "$A $FROM_SHELL $B" > /args\nCMD ["sleep", "1000"]\n',
      'web/other.Dockerfile': `FROM alpine:3.20 AS first\nRUN --mount=type=secret,id=key cp /run/secrets/key /key\nFROM alpine:3.20 AS second\nCOPY a.txt /a\nCMD ["sleep", "1000"]\n`,
      'web/a.txt': 'a\n',
      'key.txt': 'secret\n',
      'compose.yaml': `
services:
  web:
    build:
      context: ./web
      additional_contexts: { base: service:base }
      args: { A: "1", FROM_SHELL: , NOT_THERE: }
      labels: [x=y]
      tags: ["builds-extra:1"]
    init: true
    stop_signal: SIGKILL
  base:
    profiles: [never]
    build: { dockerfile_inline: "FROM alpine:3.20\\nRUN echo base > /base" }
  named:
    image: builds-named
    build: { context: ./web, dockerfile: other.Dockerfile, target: first, secrets: [key] }
    command: sleep 1000
    init: true
  same:
    image: builds-named
    pull_policy: never
    init: true
    command: sleep 1000
    depends_on: [named]
  broken:
    profiles: [broken]
    build: { dockerfile_inline: "FROM alpine:3.20\\nRUN exit 3" }
  nowhere:
    profiles: [broken]
    build: ./nowhere
secrets: { key: { file: ./key.txt } }
`,
    },
    env: { FROM_SHELL: 'shell' },
    steps: [
      'build',
      'up -d',
      'up -d',
      { args: ['up', '-d', '--build'], files: { 'web/a.txt': 'b\n' } },
      { args: ['up', '-d', '--build'], env: { FROM_SHELL: 'new' } },
      'build --build-arg B=flag web',
      'up -d --no-build',
      'build broken',
      'up -d nowhere',
      'down --rmi local',
      'up -d --build named',
      swapped('up -d'),
      'down --rmi all -v',
    ],
  },

  'watching files': {
    files: {
      'web/Dockerfile': 'FROM alpine:3.20\nCOPY . /app\nCMD ["sleep", "1000"]\n',
      'web/.dockerignore': '*.tmp\n',
      'web/src/same.txt': 'same\n',
      'web/src/gone.txt': 'gone\n',
      'web/src/run.sh': 'echo 1\n',
      'web/settings.ini': 'a\n',
      'compose.yaml': `
services:
  web:
    build: ./web
    init: true
    develop:
      watch:
        - { action: sync, path: ./web/src, target: /app/src, ignore: [ignored/] }
        - { action: sync+restart, path: ./web/settings.ini, target: /app/settings.ini }
        - { action: rebuild, path: ./web/Dockerfile }
  hook:
    ${SHELL}
    init: true
    command: sleep 1000
    develop:
      watch:
        - { action: sync, path: ./web/src, target: /first, initial_sync: true }
        - { action: sync+exec, path: ./web/src, target: /src, include: ["*.sh"], exec: { command: [sh, -c, "sh /src/run.sh | tee -a /all"] } }
        - { action: restart, path: ./restart }
  after:
    ${SHELL}
    ${WAIT.replace(', ', '\n    ')}
    depends_on: { hook: { condition: service_started, restart: true } }
`,
    },
    steps: [
      {
        args: ['watch'],
        changes: [
          { after: 'Watch enabled', files: { 'web/src/gone.txt': null, 'web/src/new/deep.txt': 'deep\n', 'web/src/ignored/a.txt': 'a\n', 'web/src/b.tmp': 'b\n' } },
          { after: 'Syncing service "web"', files: { 'web/settings.ini': 'b\n' } },
          { after: 'restarted', files: { 'web/src/run.sh': 'echo 2\n' } },
          { after: '2\n', files: { restart: '' } },
          { after: 'restarted', files: { 'web/Dockerfile': 'FROM alpine:3.20\nCOPY . /app\nRUN echo c > /c\nCMD ["sleep", "1000"]\n' } },
        ],
        interruptAfter: `Container ${PROJECT}-web-1 Started`,
      },
      ...['web', 'hook'].map((name) => ({ program: 'docker' as const, args: ['exec', `${PROJECT}-${name}-1`, 'sh', '-c', 'find /app /src /first /all /c -exec stat -c "%n %F %a %u %g %s" {} + | grep -v "^/app directory\\|/app/src directory"'] })),
      {
        args: ['up', '--watch'],
        changes: [{ after: 'Watch enabled', files: { 'web/settings.ini': 'c\n' } }],
        interruptAfter: 'restarted',
      },
      { program: 'docker', args: ['cp', `${PROJECT}-web-1:/app/settings.ini`, '-'] },
      { args: ['up', '--watch', 'after'], interruptAfter: 'Attaching to' },
      { args: ['watch', '--no-up', 'after'], interruptAfter: 'Watch enabled' },
      'down --rmi local -v',
    ],
  },

  'something is taken': {
    files: {
      'compose.yaml': `
services:
  first: { ${SHELL}, ${WAIT}, ports: ["18080:80"], container_name: taken-first }
  second: { ${SHELL}, ${WAIT}, ports: ["18080:80"], depends_on: [first] }
  missing: { image: "nobody/has-this:1", profiles: [missing] }
`,
    },
    steps: ['up -d', 'ps -a', 'up -d missing', 'up -d --no-deps second', 'down'],
  },

  'external things': {
    files: {
      'compose.yaml': `
services: { web: { ${SHELL}, ${WAIT}, networks: [net], volumes: ["data:/data"] } }
networks: { net: { external: true, name: external-net } }
volumes: { data: { external: true, name: external-data } }
`,
    },
    steps: [
      'up -d',
      { program: 'docker', args: ['network', 'create', 'external-net'] },
      'up -d',
      { program: 'docker', args: ['volume', 'create', 'external-data'] },
      'up -d',
      'down -v',
      { program: 'docker', args: ['network', 'rm', 'external-net'] },
      { program: 'docker', args: ['volume', 'rm', 'external-data'] },
    ],
  },

  'output until Ctrl+C': {
    files: { 'compose.yaml': `services: { a: { ${SHELL}, init: true, command: 'sh -c "echo ready; sleep 1000"' } }` },
    steps: [{ args: ['up'], interruptAfter: 'ready' }, 'up -d', { args: ['logs', '-f'], interruptAfter: 'ready' }, 'down'],
  },

  'single commands': {
    files: {
      'compose.yaml': `
services:
  web:
    ${SHELL}
    init: true
    command: sleep 1000
    ports: ["18481:80"]
    volumes: ["data:/data"]
    depends_on: [db]
  db: { ${SHELL}, ${WAIT} }
volumes: { data: {} }
`,
    },
    steps: [
      'run --rm web echo hello',
      'run -d --name named -e A=1 -l a=b -v ./x:/x -w /tmp -u 1000 web sleep 1000',
      'run --no-deps -P --entrypoint /bin/ls web /',
      'run -T web sh -c "exit 7"',
      'exec db sh -c "echo in; exit 3"',
      'kill -s SIGTERM db',
      'stop',
      'down --remove-orphans -v',
    ],
  },
};

/** Writes the files of all scenarios into `folder`. */
export function scenarios(folder: string): Scenario[] {
  return Object.entries(all).map(([name, { files, env = {}, steps }]) => {
    const own = join(folder, name.replaceAll(/\W/g, '-'));
    return {
      name,
      get folder() {
        for (const [path, text] of Object.entries(files)) {
          mkdirSync(dirname(join(own, path)), { recursive: true });
          writeFileSync(join(own, path), text);
        }
        return own;
      },
      env,
      steps: steps.map((step) => ({ program: 'compose', args: [], env: {}, ...(typeof step === 'string' ? { args: words(step) } : step) })),
    };
  });
}
