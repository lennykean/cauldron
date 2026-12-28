// Opens the terminal in our kernel, types, and looks at the screen.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { open } from './open.ts';

test('the prompt is the first line', async () => {
  await using screen = await open();
  await screen.prompt();
  assert.deepEqual(screen.lines, ['cauldron ~ # ']);
});

test('the prompt shows the folder and the exit code', async () => {
  await using screen = await open();
  await screen.prompt();
  await screen.run('cd /etc', 'cauldron /etc # ');
  await screen.run('false', 'cauldron /etc 1 # ');
  await screen.run('sh -c "exit 42"', 'cauldron /etc 42 # ');
  await screen.run('cd', 'cauldron ~ # ');
  await screen.run('mkdir -p a/b; cd a/b', 'cauldron ~/a/b # ');
  assert.notEqual(screen.colorOf('42 # '), -1);
});

test('runs what people type', async () => {
  await using screen = await open();
  await screen.prompt();
  assert.deepEqual(await screen.run('for i in 1 2; do echo "line $i"; done | tr a-z A-Z'), ['LINE 1', 'LINE 2']);
  assert.deepEqual(await screen.run('f() { local a=$(echo $1 | wc -c); echo $((a * 2)); }; f abc'), ['8']);
  assert.deepEqual(await screen.run('echo /etc/pass* ~'), ['/etc/passwd /root']);
  assert.deepEqual(await screen.run('ls /opt/cauldron/etc/completion'), ['cauldron        docker          docker-compose']);
  assert.deepEqual(await screen.run('for i in docker docker-compose; do readlink -f $(which $i); done'), Array(2).fill('/opt/cauldron/bin/cauldron'));
});

// If a command is there before the answer, the answer is typed into the program that the command starts.
test('the shell asks the terminal nothing', async () => {
  await using screen = await open();
  await screen.prompt();
  await screen.run('printf "no line break"', 'no line breakcauldron ~ # ');
  await screen.run('echo', 'cauldron ~ # ');
  screen.type('echo a\x1b[A\x1b[B\t');
  await sleep(300);
  assert.doesNotMatch(screen.output, /\x1b\[[>?]?\d*[cn]/);
});

test('wget asks Scry for https addresses', async () => {
  // Here, Scry is another program in the container.
  await using screen = await open({ '/etc/hosts': { content: Buffer.from('127.0.0.1 scry\n') } });
  await screen.prompt();
  await screen.run("(printf 'HTTP/1.0 200 OK\\r\\n\\r\\nhello\\n' | nc -l -p 80 > asked &)");
  await screen.run('until netstat -tln | grep -q ":80 "; do sleep 0.1; done');
  assert.deepEqual(await screen.run('wget -q -O - "https://example.org:8443/a?b=c"'), ['hello']);
  assert.deepEqual(await screen.run('head -n 1 asked'), ['GET /https/example.org:8443/a?b=c HTTP/1.1']);
});

test('history survives', async () => {
  await using screen = await open();
  await screen.prompt();
  await screen.run('echo one');
  await screen.run('echo two');
  screen.type('\x1b[A\x1b[A');
  await screen.prompt('cauldron ~ # echo one');
  assert.deepEqual(await screen.run(''), ['one']);
  screen.type('\x12tw');
  await screen.until(({ lines }) => lines.at(-1)!.endsWith(': echo two'), 'the search in the history');
  assert.deepEqual(await screen.run(''), ['two']);
  assert.equal(Buffer.from(await screen.read('/root/.ash_history')).toString(), 'echo one\necho two\necho one\necho two\n');
  await screen.run('sh', 'cauldron ~ # ');
  screen.type('\x1b[A\x1b[A');
  await screen.prompt('cauldron ~ # echo two');
});

test('Ctrl-C and Ctrl-Z', async () => {
  await using screen = await open();
  await screen.prompt();
  screen.type('echo not this\x03');
  await screen.prompt('cauldron ~ 130 # ');
  const start = async (program: string) => {
    screen.type(`${program}\r`);
    await screen.until(({ line }) => line === '', program);
    await sleep(300);
  };
  await start('sleep 100');
  screen.type('\x03');
  await screen.prompt('cauldron ~ 130 # ');
  await start('sleep 100');
  screen.type('\x1a');
  await screen.until(({ lines }) => lines.some((line) => /Stopped +sleep 100/.test(line)), 'the stopped job');
  await start('fg');
  screen.type('\x03');
  await screen.prompt('cauldron ~ 130 # ');
});
