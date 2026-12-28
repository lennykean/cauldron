// Some scripts run Blink under Node. An emulated program can ask for a lot of
// memory, so this never happens directly on the PC: the script starts itself
// again in a container with a limit.
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import { ROOT } from './server.mjs';

export function moveToContainer() {
  if (process.env.IN_CONTAINER) return;
  const script = basename(process.argv[1]);
  const settings = ['PROGRAMS', 'BLINK_FLAGS', 'GUEST_ENV'].filter((k) => process.env[k]);
  const r = spawnSync('docker', ['run', '--rm', '--name', `cauldron-cpu-node-${process.pid}`, '--cpus', '4', '--memory', '4g',
    '-v', `${ROOT}:/work:ro`, '-w', '/work', '-e', 'IN_CONTAINER=1', ...settings.flatMap((k) => ['-e', `${k}=${process.env[k]}`]),
    'cauldron-cpu-emsdk:7.0.5', 'node', `scripts/${script}`, ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
