// Runs our git in a container against a server on this PC, over HTTP and HTTPS. With
// cauldron-bridge it encrypts itself, and without the bridge it goes through Scry. Nobody should
// notice which it is, so most tests run in both ways with the same results.
//
// With GIT_TOOLS=FOLDER, the programs come from there, to try out changes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { SITE } from '../../curl/test/bridge-off.ts';
import { runWithNetwork } from '../../curl/test/network.ts';
import { HOST, PASSWORD, startServer, type TestServer, USER } from '../../curl/test/server.ts';
import { addToolSettings } from '../../../../machine/src/tool-settings.ts';
import { ENV, toolFiles } from './container.ts';

let server: TestServer;
before(async () => (server = await startServer()));
after(() => server.close());

/** Runs git on this PC, without anybody's settings. */
function gitHere(folder: string, ...args: string[]): string {
  const env = Object.fromEntries(ENV.map((entry) => entry.split(/=(.*)/s).slice(0, 2)));
  return execFileSync('git', args, {
    cwd: `${server.repositories}/${folder}`, encoding: 'utf8',
    env: { ...env, PATH: process.env.PATH, HOME: server.repositories, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

/** Puts a repository on the server, with 20 commits and a file of 600 KB. Returns its last commit. */
function createRepository(name: string): string {
  gitHere('', 'init', '-q', '-b', 'main', `${name}-work`);
  const folder = `${name}-work`;
  writeFileSync(`${server.repositories}/${folder}/numbers`, Array.from({ length: 100_000 }, (_, index) => `${index}\n`).join(''));
  for (let number = 1; number <= 20; number++) {
    writeFileSync(`${server.repositories}/${folder}/file`, `${number}\n`.repeat(number * 50));
    gitHere(folder, 'add', '.');
    gitHere(folder, 'commit', '-q', '-m', `Number ${number}`);
  }
  gitHere(folder, 'tag', '-a', 'v1', '-m', 'The first one');
  gitHere('', 'clone', '-q', '--bare', folder, `${name}.git`);
  gitHere(`${name}.git`, 'config', 'uploadpack.allowFilter', 'true');
  gitHere(`${name}.git`, 'update-server-info');
  return gitHere(folder, 'rev-parse', 'HEAD');
}

/** `r` shows a command, its output and its exit code. $S is the server, over TLS. */
const PRELUDE = `
r() { echo "\\$ $*"; "$@"; local code=$?; [ $code = 0 ] || echo "=> $code"; }
git config --global advice.detachedHead false
git config --global init.defaultBranch main
export GIT_SSL_CAINFO=/authority.pem
cat > /tmp/askpass <<'END'
#!/bin/sh
echo "asked: $1" >> /tmp/questions
case $1 in User*) echo '${USER}' ;; *) echo '${PASSWORD}' ;; esac
END
chmod +x /tmp/askpass
`;

async function runGit(script: string, { bridge = true, env = [] as string[] } = {}): Promise<{ lines: string[]; log: string[] }> {
  const host = bridge ? HOST : SITE;
  const variables = `S=https://${host}:${server.https} H=http://${HOST}:${server.http} U=https://${host}:${server.untrusted}\n`;
  const { output, log } = await runWithNetwork(server, `${variables}${PRELUDE}${script}`, {
    bridge, seconds: 120, files: toolFiles(), env: addToolSettings([...ENV, ...env], { place: 'extension', bridge }),
  });
  const plain = Buffer.from(output, 'latin1').toString().replaceAll(`${host}:${server.https}`, 'SERVER');
  return { lines: plain.trim().split('\n'), log };
}

for (const bridge of [true, false]) {
  const way = `with the bridge ${bridge ? 'on' : 'off'}`;

  test(`clones and fetches, ${way}`, async () => {
    const name = `read-${bridge}`;
    const head = createRepository(name);
    const { lines, log } = await runGit(`
      r git ls-remote $S/git/${name}.git
      r git clone $S/git/${name}.git full
      git -C full rev-parse HEAD
      git -C full fsck && git -C full status --short && wc -l < full/numbers
      r git clone -q --depth 1 $S/git/${name}.git shallow
      git -C shallow rev-list --count HEAD
      r git -C shallow fetch -q --unshallow
      git -C shallow rev-list --count HEAD
      r git clone -q --filter=blob:none --no-checkout $S/git/${name}.git partial
      git -C partial rev-list --objects --all --missing=print | grep -c '^?'
      r git -C partial checkout -q main
      git -C partial rev-list --objects --all --missing=print | grep -c '^?'
      r git -c protocol.version=0 clone -q $S/git/${name}.git old && git -C old rev-parse HEAD
      r git clone $S/moved/${name}.git moved
      git -C moved config remote.origin.url
      r git clone $S/git/missing.git
      r git -C full fetch
      r git -C full remote show origin`, { bridge });
    const tag = gitHere(`${name}.git`, 'rev-parse', 'v1');
    assert.deepEqual(log, []);
    assert.deepEqual(lines, [
      `$ git ls-remote https://SERVER/git/${name}.git`,
      `${head}\tHEAD`, `${head}\trefs/heads/main`, `${tag}\trefs/tags/v1`, `${head}\trefs/tags/v1^{}`,
      `$ git clone https://SERVER/git/${name}.git full`, "Cloning into 'full'...",
      head, '100000',
      `$ git clone -q --depth 1 https://SERVER/git/${name}.git shallow`, '1',
      '$ git -C shallow fetch -q --unshallow', '20',
      `$ git clone -q --filter=blob:none --no-checkout https://SERVER/git/${name}.git partial`, '21',
      '$ git -C partial checkout -q main', '19',
      `$ git -c protocol.version=0 clone -q https://SERVER/git/${name}.git old`, head,
      `$ git clone https://SERVER/moved/${name}.git moved`, "Cloning into 'moved'...",
      `warning: redirecting to https://SERVER/git/${name}.git/`, `https://SERVER/moved/${name}.git`,
      '$ git clone https://SERVER/git/missing.git', "Cloning into 'missing'...",
      "fatal: repository 'https://SERVER/git/missing.git/' not found", '=> 128',
      '$ git -C full fetch',
      '$ git -C full remote show origin', '* remote origin',
      `  Fetch URL: https://SERVER/git/${name}.git`, `  Push  URL: https://SERVER/git/${name}.git`,
      '  HEAD branch: main', '  Remote branch:', '    main tracked', "  Local branch configured for 'git pull':",
      '    main merges with remote main', "  Local ref configured for 'git push':", '    main pushes to main (up to date)',
    ]);
  });

  test(`asks for passwords and pushes, ${way}`, async () => {
    const name = `write-${bridge}`;
    const head = createRepository(name);
    const { lines, log } = await runGit(`
      export GIT_TERMINAL_PROMPT=0
      r git clone $S/private/${name}.git refused
      export GIT_ASKPASS=/tmp/askpass
      r git clone -q $S/private/${name}.git own
      cat /tmp/questions; rm /tmp/questions
      cd own
      git config credential.helper store
      echo more > more; git add .; git commit -qm 'One more'
      r git push
      cat /tmp/questions ~/.git-credentials; rm /tmp/questions
      seq 400000 > large; git add .; git commit -qm 'A large one'
      # Larger than the buffer, so git sends it in pieces and does not know the length before.
      r git -c http.postBuffer=65536 push -q
      r git push origin HEAD:refs/heads/topic
      r git push -q origin --delete topic
      git reset -q --hard HEAD~2; echo other > other; git add .; git commit -qm 'Something else'
      r git push
      r git push -q --force
      git rev-parse HEAD
      ls /tmp/questions
      unset GIT_ASKPASS; export HOME=/tmp
      echo 'machine ${bridge ? HOST : SITE} login ${USER} password "${PASSWORD}"' > /tmp/.netrc
      git ls-remote $S/private/${name}.git HEAD`, { bridge });
    assert.deepEqual(log, []);
    const last = gitHere(`${name}.git`, 'rev-parse', 'main');
    const port = `%3a${server.https}`;
    assert.deepEqual(lines.map((line) => line.replace(/[0-9a-f]{7}\.\.[0-9a-f]{7}/, 'OLD..NEW')), [
      `$ git clone https://SERVER/private/${name}.git refused`, "Cloning into 'refused'...",
      "fatal: could not read Username for 'https://SERVER': terminal prompts disabled", '=> 128',
      `$ git clone -q https://SERVER/private/${name}.git own`,
      "asked: Username for 'https://SERVER': ", `asked: Password for 'https://${USER}@SERVER': `,
      '$ git push', `To https://SERVER/private/${name}.git`, '   OLD..NEW  main -> main',
      "asked: Username for 'https://SERVER': ", `asked: Password for 'https://${USER}@SERVER': `,
      `https://${USER}:pass%20word%3a%c3%bc@${bridge ? HOST : SITE}${port}`,
      '$ git -c http.postBuffer=65536 push -q',
      '$ git push origin HEAD:refs/heads/topic', `To https://SERVER/private/${name}.git`, ' * [new branch]      HEAD -> topic',
      '$ git push -q origin --delete topic',
      '$ git push', `To https://SERVER/private/${name}.git`, ' ! [rejected]        main -> main (non-fast-forward)',
      `error: failed to push some refs to 'https://SERVER/private/${name}.git'`,
      'hint: Updates were rejected because the tip of your current branch is behind',
      "hint: its remote counterpart. If you want to integrate the remote changes,",
      "hint: use 'git pull' before pushing again.",
      "hint: See the 'Note about fast-forwards' in 'git push --help' for details.", '=> 1',
      '$ git push -q --force', last,
      'ls: /tmp/questions: No such file or directory',
      `${last}\tHEAD`,
    ]);
    assert.equal(gitHere(`${name}.git`, 'rev-parse', 'main~1'), head);
    gitHere(`${name}.git`, 'fsck', '--strict');
    const uploads = server.requests.filter((request) => request.startsWith(`POST /private/${name}.git/git-receive-pack`));
    // Scry collects an upload before it sends it.
    assert.equal(uploads.some((request) => request.endsWith(' in pieces')), bridge, uploads.join('\n'));
  });
}

test('remembers a password for a while', async () => {
  createRepository('cached');
  const { lines, log } = await runGit(`
    export GIT_ASKPASS=/tmp/askpass
    git config --global credential.helper 'cache --timeout=60'
    r git ls-remote $S/private/cached.git refs/heads/main
    r git ls-remote $S/private/cached.git refs/heads/main
    grep -c . /tmp/questions
    git credential-cache exit
    r git ls-remote $S/private/cached.git refs/heads/main
    grep -c . /tmp/questions`);
  assert.deepEqual(log, []);
  assert.deepEqual(lines.filter((line) => /^\d+$/.test(line)), ['2', '4'], lines.join('\n'));
});

test('says why it does not reach a site', async () => {
  const { lines } = await runGit(`r git ls-remote https://${SITE}:1/project.git`, { bridge: false });
  assert.deepEqual(lines, [
    `$ git ls-remote https://${SITE}:1/project.git`,
    'remote: Scry could not reach upstream server (FETCH_FAILED).',
    `fatal: unable to access 'https://${SITE}:1/project.git/': The requested URL returned error: 502`, '=> 128',
  ]);
});

test('trusts only who signs for the server', async () => {
  createRepository('trust');
  const { lines } = await runGit(`
    unset GIT_SSL_CAINFO
    r git ls-remote $S/git/trust.git HEAD
    r env GIT_SSL_CAINFO=/authority.pem git ls-remote $U/git/trust.git HEAD
    r git -c http.sslVerify=false ls-remote $U/git/trust.git refs/heads/main
    r env SSL_CERT_FILE=/authority.pem git ls-remote $S/git/trust.git refs/heads/main`);
  const failures = lines.filter((line) => line.startsWith('fatal: '));
  assert.equal(failures.length, 2, lines.join('\n'));
  for (const failure of failures) assert.match(failure, /^fatal: unable to access .*(certificate|SSL|TLS)/i);
  assert.equal(lines.filter((line) => line.endsWith('\trefs/heads/main')).length, 2, lines.join('\n'));
});

test('works over plain HTTP, also with a server that only has files', async () => {
  const head = createRepository('plain');
  const { lines, log } = await runGit(`
    r git clone -q $H/git/plain.git plain && git -C plain rev-parse HEAD
    r git clone -q $H/files/plain.git files && git -C files rev-parse HEAD && git -C files fsck
    mkdir outer && cd outer && git init -q
    r git submodule --quiet add $H/git/plain.git inner && cat .gitmodules && git -C inner rev-parse HEAD`);
  assert.deepEqual(log, []);
  assert.deepEqual(lines.filter((line) => /^[0-9a-f]{40}$/.test(line)), [head, head, head], lines.join('\n'));
});

test('is what is in the folder', () => {
  const files = toolFiles();
  const helper = files['/opt/cauldron/libexec/git-core/git-remote-http'];
  assert.ok(helper && files['/opt/cauldron/libexec/git-core/git-remote-https'], 'there is no helper for HTTPS');
});
