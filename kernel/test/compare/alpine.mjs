// Runs command lines in a real Alpine container.
import { spawnSync } from 'node:child_process';
import { FILES, TIME } from './files.mjs';

const IMAGE = 'cauldron-kernel-alpine:3.25.1';
export const HOST_NAME = 'box';
export const ENV = ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME=/root', 'TZ=UTC0'];

/** A tar archive with test files, so that Linux gets the same as we do. */
export function archive(files) {
  const blocks = [];
  const encoder = new TextEncoder();
  for (const [path, { content, link, mode, uid = 0, gid = 0, time = TIME }] of Object.entries(files)) {
    const isDirectory = !content && link === undefined;
    const header = new Uint8Array(512);
    const put = (at, text) => header.set(encoder.encode(text), at);
    const octal = (at, size, value) => put(at, `${value.toString(8).padStart(size - 1, '0')}\0`);
    put(0, path.slice(1) + (isDirectory ? '/' : ''));
    octal(100, 8, mode ?? (link !== undefined ? 0o777 : isDirectory ? 0o755 : 0o644));
    octal(108, 8, uid);
    octal(116, 8, gid);
    octal(124, 12, content?.length ?? 0);
    octal(136, 12, time / 1000);
    put(148, '        ');
    put(156, link !== undefined ? '2' : isDirectory ? '5' : '0');
    put(157, link ?? '');
    put(257, 'ustar\x0000');
    octal(148, 7, header.reduce((sum, byte) => sum + byte, 0));
    blocks.push(header);
    if (content) blocks.push(content, new Uint8Array(-content.length & 511));
  }
  blocks.push(new Uint8Array(1024));
  return Buffer.concat(blocks);
}

const UNTIMED = Object.entries(FILES).filter(([, file]) => !file.content).map(([path]) => path).reverse().join(' ');

/** Makes sure that the image is there, under a name of our own. */
function prepareImage() {
  if (spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore' }).status === 0) return;
  const official = IMAGE.replace('cauldron-kernel-', '');
  for (const args of [['pull', '--quiet', official], ['tag', official, IMAGE], ['rmi', official]]) {
    if (spawnSync('docker', args, { stdio: 'ignore' }).status !== 0) throw new Error(`docker ${args.join(' ')} failed`);
  }
}

/**
 * @param {string[]} commands
 * @returns what each one wrote and its exit code, and some files of the system
 */
export function runInAlpine(commands) {
  prepareImage();
  const base64 = (data) => Buffer.from(data).toString('base64');
  const SYSTEM = ['/etc/passwd', '/etc/group', '/etc/shells', '/etc/hostname', '/etc/hosts'];
  // Each command starts with fresh files. Its output comes back in base64, after a
  // line with its number and exit code.
  const script = `
    echo '${base64(archive({ '/t': {}, ...FILES }))}' | base64 -d > /tmp/files.tar
    for file in ${SYSTEM.join(' ')}; do echo "@ $file 0"; base64 $file; done
    run() {
      rm -rf /t; tar -xf /tmp/files.tar -C /; cd /t
      # BusyBox's tar does not set the times of links, and spoils those of directories.
      touch -h -d @${TIME / 1000} ${UNTIMED} /t
      env -i ${ENV.join(' ')} sh -c "$(echo $2 | base64 -d)" < /dev/null > /tmp/output 2>&1
      echo "@ $1 $?"; base64 /tmp/output
    }
    ${commands.map((command, index) => `run ${index} ${base64(command)}`).join('\n    ')}
  `;
  const { status, stdout, stderr } = spawnSync('docker', [
    'run', '--rm', '-i', '--name', 'cauldron-kernel-compare', '--hostname', HOST_NAME,
    '--cpus', '4', '--cpuset-cpus', '0', '--memory', '4g', IMAGE, 'sh',
  ], { input: script, maxBuffer: 1 << 28 });
  if (status !== 0) throw new Error(`Alpine: ${stderr}`);
  const parts = Object.fromEntries(stdout.toString().split('@ ').slice(1).map((part) => {
    const [head, ...lines] = part.split('\n');
    const [name, code] = head.split(' ');
    return [name, { status: Number(code), output: Buffer.from(lines.join(''), 'base64') }];
  }));
  return {
    system: Object.fromEntries(SYSTEM.map((path) => [path, parts[path].output])),
    results: commands.map((_, index) => parts[index]),
  };
}
