// A Compose file that makes the same container.

import { splitCommand } from '@cauldron/shared';
import { labelsOf, terminalConfig, type RunOptions } from './run-options.ts';

/** Words that YAML would read as something else, such as `no` or `5432:5432`, are in quotes. */
const text = (value: string): string => (/^[A-Za-z/][\w./@-]*$/.test(value) && !/^(true|false|yes|no|on|off|null|y|n)$/i.test(value) ? value : JSON.stringify(value));

export function composeText(options: RunOptions): string {
  const { image, name, command, entrypoint, ports, environment, restart, user, workingDir, hostname, memory, cpus, init, platform } = options;
  const { OpenStdin, Tty } = terminalConfig(options);
  const volumes = options.volumes.filter((volume) => !volume.home);
  const line = (key: string, value: string) => (value ? [`    ${key}: ${text(value)}`] : []);
  const list = (key: string, values: string[]) => (values.length > 0 ? [`    ${key}:`, ...values.map((value) => `      - ${text(value)}`)] : []);
  // Keep engine references and file names intact through Compose interpolation.
  const map = (key: string, pairs: { name: string; value: string }[]) => (pairs.length > 0 ? [`    ${key}:`, ...pairs.map(({ name, value }) => `      ${text(name)}: ${JSON.stringify(value.replaceAll('$', () => '$$'))}`)] : []);
  const kept = [...new Set(volumes.map(({ source }) => source.split('/')[0]!).filter(Boolean))];
  return [
    'services:',
    `  ${text(name || 'app')}:`,
    ...line('image', image),
    ...line('platform', platform),
    ...list('entrypoint', splitCommand(entrypoint)),
    ...list('command', splitCommand(command)),
    ...list('ports', ports.map(({ outside, inside }) => (outside ? `${outside}:${inside}` : inside))),
    ...map('environment', environment),
    ...list('volumes', volumes.map(({ source, target, readOnly }) => `${source ? `${source}:` : ''}${target}${readOnly ? ':ro' : ''}`)),
    ...map('labels', labelsOf(options)),
    ...line('user', user),
    ...line('working_dir', workingDir),
    ...line('hostname', hostname),
    ...line('restart', restart),
    ...line('mem_limit', memory),
    ...(cpus ? [`    cpus: ${cpus}`] : []),
    ...(init ? ['    init: true'] : []),
    ...(OpenStdin ? ['    stdin_open: true'] : []),
    ...(Tty ? ['    tty: true'] : []),
    // The same data as now, and not an empty volume with the name of the project in front.
    ...(kept.length > 0 ? ['', 'volumes:', ...kept.flatMap((volume) => [`  ${text(volume)}:`, `    name: ${text(volume)}`])] : []),
    '',
  ].join('\n');
}
