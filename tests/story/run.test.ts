import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

function run(t: TestContext, name: string, fixture: string, ...options: string[]) {
  const out = mkdtempSync(join(tmpdir(), 'story-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, [
    '--input-type=module', '--eval', `${fixture}\nawait import('./run.ts');`,
    name, '--out', out, ...options,
  ], { cwd: import.meta.dirname, encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' });
  assert.ifError(child.error);
  assert.equal(child.stderr, '');
  const { played } = JSON.parse(readFileSync(join(out, 'story.json'), 'utf8'));
  return { status: child.status, played };
}

test('a missing project field fails the working day even when its dependent steps cannot run', (t) => {
  const { status, played } = run(t, 'day', `
    import { day } from './day.ts';
    const [open, create] = day;
    open.play = async ({ detours }) => { detours.push('no project field'); return ''; };
    const play = create.play;
    create.play = story => play({ ...story, editor: { page: { frames: () => [] } } });
  `, '--until', 'change');
  assert.match(played[1].text, /does not ask for a project/);
  assert.equal(played[2].result, 'not tried');
  assert.equal(status, 1);
  assert.equal(played[1].result, 'failed');
});

test('a required step cannot be skipped because its dependency is missing', (t) => {
  const { status, played } = run(t, 'typing', `
    import { typing } from './typing.ts';
    typing.shift();
  `, '--until', 'quiet');
  assert.equal(played[0].result, 'not tried');
  assert.equal(status, 1);
});

for (const [name, reason] of [
  ['start', 'containers lookup failed'],
  ['preview', 'project lookup failed'],
  ['network', 'cauldron.showNetwork not found'],
  ['edit', 'Missing compose.yaml in Explorer'],
  ['terminal', 'workbench.action.terminal.new not found'],
  ['reload', 'reload failed'],
]) {
  test(`community fails when ${reason}`, (t) => {
    const { status, played } = run(t, 'community', `
      import { community } from './community.ts';
      const step = community.find(step => step.name === '${name}');
      const frame = {
        $$: async () => [],
        async evaluate(fn, name) {
          if (['cauldron.showNetwork', 'workbench.action.terminal.new'].includes(name)) throw new Error(name + ' not found');
        },
      };
      const editor = {
        page: { url: () => 'http://cauldron.localhost', mainFrame: () => frame, async reload() { throw new Error('reload failed'); } },
        async webview(name) { throw new Error(name + ' lookup failed'); },
      };
      community.splice(0, community.length, { ...step, needs: [], play: story => step.play({ ...story, editor }) });
    `);
    assert.equal(status, 1, played[0].text);
    assert.equal(played[0].result, 'failed');
    assert.equal(played[0].text, reason);
  });
}

for (const [reason, output, error] of [
  ['nonzero exit', 'output 1\n42\nexit 1 3', 'Exit 3'],
  ['stale output', '42\noutput 1\nexit 1 0', 'Missing 42'],
  ['extra digit', 'output 1\n142\nexit 1 0', 'Missing 42'],
  ['separate records', 'output 1\n4\n2\nexit 1 0', 'Missing 42'],
]) {
  test(`community rejects a query with ${reason}`, (t) => {
    const { status, played } = run(t, 'community', `
      import { community } from './community.ts';
      const step = community.find(step => step.name === 'query');
      let terminal = '#';
      const frame = {
        async click() {},
        async evaluate() { return true; },
        async $$eval() { return terminal; },
        page: () => ({ keyboard: { async type() { terminal = ${JSON.stringify(output)}; } } }),
      };
      const editor = { page: { url: () => 'http://cauldron.localhost', mainFrame: () => frame } };
      community.splice(0, community.length, { ...step, needs: [], play: story => step.play({ ...story, editor }) });
    `);
    assert.equal(status, 1);
    assert.equal(played[0].result, 'failed');
    assert.ok(played[0].text.startsWith(error), played[0].text);
  });
}

const noState = 'GET /cauldron/v1/state is not part of the API that wci supports';
for (const [name, response, reason, visible, expected, message] of [
  ['community', 200, '', true, 1, 'timeline lookup failed'],
  ['community', 404, noState, false, 0, 'Rewind unsupported'],
  ['community', 404, noState, true, 1, 'Rewind is visible'],
  ['community', 404, 'No such project', false, 1, 'Unexpected response'],
  ['community', 500, noState, false, 1, 'Unexpected response'],
  ['rewind', 404, noState, false, 1, 'Rewind unsupported'],
  ['rewind', 200, '', true, 1, 'timeline lookup failed'],
] as const) {
  test(`${name} checks Rewind (HTTP ${response}, visible ${visible}, ${message})`, (t) => {
    const { status, played } = run(t, name, `
      import { ${name} as steps } from './community.ts';
      import { jsonResponse } from '../../extension/api-client/src/index.ts';
      const step = steps.find(step => step.name === 'rewind');
      const engine = { connection: { async request({ method, path }) {
        if (method !== 'GET' || path !== '/cauldron/v1/state') throw new Error('Wrong capability check');
        return jsonResponse(${response}, { message: ${JSON.stringify(reason)} });
      } } };
      const frame = {
        async evaluate() {},
        async $() { return { isVisible: async () => true, evaluate: async () => ${visible} }; },
      };
      const editor = {
        page: { url: () => 'http://cauldron.localhost', mainFrame: () => frame },
        async webview(name) { throw new Error(name + ' lookup failed'); },
      };
      steps.splice(0, steps.length, { ...step, needs: [], play: story => step.play({ ...story, editor, engine }) });
    `);
    assert.equal(status, expected);
    assert.equal(played[0].result, expected ? 'failed' : 'ok');
    assert.ok(played[0].text.startsWith(message), played[0].text);
  });
}

for (const [optional, error, result, code] of [
  [false, 'NotThereYet', 'failed', 1],
  [true, 'NotThereYet', 'not there yet', 0],
  [true, 'Error', 'failed', 1],
] as const) {
  test(`${optional ? 'optional' : 'required'} step throwing ${error} reports ${result}`, (t) => {
    const { status, played } = run(t, 'day', `
      import { day } from './day.ts';
      import { NotThereYet } from './story.ts';
      day.splice(0, day.length, {
        name: 'feature', title: 'Feature', optional: ${optional},
        async play() { throw new ${error}('unavailable'); },
      });
    `);
    assert.equal(played[0].result, result);
    assert.equal(played[0].text, 'unavailable');
    assert.equal(status, code);
  });
}

test('a successful workaround through --until does not require later steps', (t) => {
  const { status, played } = run(t, 'day', `
    import { day } from './day.ts';
    day[0].play = async ({ detours }) => { detours.push('opened manually'); return ''; };
  `, '--until', 'open');
  assert.equal(played.length, 1);
  assert.equal(played[0].result, 'workaround');
  assert.equal(status, 0);
});
