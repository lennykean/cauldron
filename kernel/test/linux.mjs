// Runs the programs of programs/linux on real Linux and on our kernel. They try
// many calls in many situations, and must print the same.
//   node test/linux.mjs             all of them
//   node test/linux.mjs paths       only one
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { archive } from './compare/alpine.mjs';
import { startChrome } from './chrome.mjs';
import { startServer } from './server.mjs';
import { limitThisScript } from '../../tools/limit.ts';

limitThisScript({ megabytes: 3000, seconds: 300 });
const PROGRAMS = ['paths', 'files', 'processes', 'rights'].filter((name) => name.includes(process.argv[2] ?? ''));
const USERS = { rights: { uid: 1000, gid: 1000, groups: [1000, 2000] } };

/** What the program `rights` finds in /t: files of several owners, with many modes. */
function filesFor(name) {
  const files = { '/t': {} };
  if (name !== 'rights') return files;
  const owners = {
    mine: { uid: 1000, gid: 1000 },
    'my-group': { uid: 0, gid: 1000 },
    'my-other-group': { uid: 0, gid: 2000 },
    theirs: { uid: 0, gid: 0 },
  };
  const content = new TextEncoder().encode('content');
  for (const [who, owner] of Object.entries(owners)) {
    for (const mode of [0o000, 0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001, 0o777, 0o6777, 0o6666]) {
      files[`/t/f-${who}-${mode.toString(8)}`] = { content, mode, ...owner };
    }
    for (const mode of [0o000, 0o500, 0o300, 0o600, 0o700, 0o050, 0o030, 0o070, 0o005, 0o003, 0o007, 0o777, 0o1777, 0o2777]) {
      const directory = `/t/d-${who}-${mode.toString(8)}`;
      files[directory] = { mode, ...owner };
      files[`${directory}/theirs`] = { content, mode: 0o644 };
      files[`${directory}/mine`] = { content, mode: 0o600, uid: 1000, gid: 1000 };
      files[`${directory}/sub`] = {};
    }
  }
  return files;
}

/** Lines that are different, and why. */
const DIFFERENCES = JSON.parse(readFileSync(new URL('./compare/linux-differences.json', import.meta.url), 'utf8'));

function runOnLinux(name) {
  const { uid, gid, groups } = USERS[name] ?? { uid: 0, gid: 0, groups: [0] };
  const folder = fileURLToPath(new URL('../build/linux', import.meta.url));
  const { status, stdout, stderr } = spawnSync('docker', [
    'run', '--rm', '-i', '--name', 'cauldron-kernel-compare', '--cpus', '4', '--memory', '4g', '--init',
    '-v', `${folder}:/programs:ro`, 'cauldron-kernel-toolchain:3', 'sh', '-c',
    `cp /programs/${name} /bin/${name}; tar -xpf - -C /; cd /t
    exec setpriv --reuid ${uid} --regid ${gid} --groups ${groups} /bin/${name}`,
  ], { input: archive(filesFor(name)), encoding: 'utf8', maxBuffer: 1 << 28 });
  return { status, output: stdout + stderr };
}

const server = await startServer();
const chrome = await startChrome();
let unexplained = 0;
try {
  const page = await chrome.openPage(`${server.url}/test/compare/page.html`, {
    onConsole: (type, text) => console.log(`  [${type}] ${text}`),
  });
  await page.waitFor('window.compare');
  for (const name of PROGRAMS) {
    const program = readFileSync(new URL(`../build/linux/${name}.wasm`, import.meta.url)).toString('base64');
    const files = Object.fromEntries(Object.entries(filesFor(name)).map(([path, file]) =>
      [path, { ...file, content: file.content && Buffer.from(file.content).toString('base64') }]));
    files[`/bin/${name}`] = { content: program, mode: 0o755 };
    files['/tmp'] = { mode: 0o1777 };
    await page.evaluate(`compare.prepare(${JSON.stringify(files)})`);
    const linux = runOnLinux(name);
    const options = { env: ['PATH=/bin'], user: USERS[name], timeout: 60_000 };
    const result = await page.evaluate(`compare.run('${name}', ${JSON.stringify(options)})`);
    const ours = { status: result.status, output: Buffer.from(result.output, 'base64').toString('utf8') };
    const [a, b] = [linux.output.split('\n'), ours.output.split('\n')];
    const known = DIFFERENCES[name] ?? {};
    const met = new Set();
    let different = 0;
    let explained = 0;
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
      if (a[index] === b[index]) continue;
      const reason = Object.keys(known).find((start) => a[index]?.startsWith(start));
      if (reason !== undefined) {
        met.add(reason);
        explained++;
        continue;
      }
      if (different++ < 12) console.log(`  Linux: ${a[index]}\n  here:  ${b[index]}`);
    }
    for (const start of Object.keys(known)) {
      if (met.has(start)) continue;
      different++;
      console.log(`  "${start}" is the same now. Remove it from linux-differences.json.`);
    }
    if (linux.status !== ours.status) {
      different++;
      console.log(`  exit code on Linux ${linux.status}, here ${ours.status}`);
    }
    if (result.log.length) console.log(`  log: ${result.log.join('\n')}`);
    unexplained += different;
    console.log(`${different ? 'DIFFERENT' : 'ok'}  ${name}: ${a.length - different - explained} of ${a.length} lines are the same as on Linux` +
      `${explained ? `, ${explained} differ for a known reason` : ''}${different ? `, ${different} differ` : ''}`);
  }
} finally {
  await chrome.close();
  await server.close();
}
process.exitCode = unexplained ? 1 : 0;
