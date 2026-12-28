import { commands } from '../src/commands.ts';

export default [
  commands('docker-cli', {
    version: ['docker', '--version'],
    'compose-version': ['docker', 'compose', 'version'],
    'buildx-version': ['docker', 'buildx', 'version'],
    entrypoint: { run: ['--version'], entrypoint: true },
    help: 'docker run --help | head -n 12; docker help nosuchcommand; echo $?',
    contexts: 'docker context create other --docker host=tcp://127.0.0.1:1; docker context ls; docker context use other; docker context show; cat ~/.docker/config.json',
    // Nobody answers there.
    'no-daemon': 'docker -H tcp://127.0.0.1:1 ps; echo $?; docker ps 2>&1 | head -n 1',
    'compose-config': { run: 'docker compose config; docker compose --profile full config --services; docker compose config --images', files: ['compose.yaml', 'base.yaml'], env: ['NAME=Ann'] },
    'compose-invalid': 'printf "services:\\n  web:\\n    imagee: x\\n" >compose.yaml; docker compose config; echo $?',
    start: { benchmark: 'Starts the Docker client 5 times', run: 'for i in 1 2 3 4 5; do docker --version >/dev/null; done' },
  }),
];
