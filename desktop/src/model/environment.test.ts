import assert from 'node:assert/strict';
import test from 'node:test';
import { browserExtensionChecks, diskAt, diskDraft, limitDraft, pendingDisk, pendingLimits, resourceUsage, storageUsage } from './environment.ts';

test('configured usage follows measured samples, including actual zeros', () => {
  assert.equal(resourceUsage(undefined), undefined);
  assert.deepEqual(resourceUsage({ cpu: 1.25, machine: { cpus: 6, memory: { used: 2 ** 30, total: 8 * 2 ** 30 } } }, { cpus: 6, memory: 8 * 2 ** 30 }), {
    cpu: '1.3 of 6',
    memory: '1.0 of 8 GB',
  });
  assert.deepEqual(resourceUsage({ cpu: 0, machine: { cpus: 2, memory: { used: 0, total: 2 ** 30 } } }, { cpus: 2, memory: 2 ** 30 }), {
    cpu: '0.0 of 2',
    memory: '0.0 of 1 GB',
  });
});

test('small, nonzero samples retain their units', () => {
  assert.deepEqual(resourceUsage({ cpu: 0.01, machine: { cpus: 4, memory: { used: 16 * 2 ** 20, total: 4 * 2 ** 30 } } }, { cpus: 4, memory: 4 * 2 ** 30 }), {
    cpu: '<0.1 of 4', memory: '16 MB of 4 GB',
  });
  assert.equal(storageUsage({ used: 12e6, size: 60e9, free: 4e9 }, true)?.amount, '12 MB of 60 GB');
});

test('storage uses the measured disk and only offers backup for the matching host', () => {
  assert.equal(storageUsage(null, true), undefined);
  assert.equal(storageUsage(undefined, false), undefined);
  const disk = { used: 2e9, size: 14e9, free: 5e9 };
  assert.deepEqual(storageUsage(disk, true), { amount: '2.0 of 14 GB', backup: true });
  assert.deepEqual(storageUsage({ used: 0, free: 0 }, false), { amount: '0 B', backup: false });
  assert.equal(storageUsage(disk, false)?.backup, false);
  assert.equal(storageUsage({ ...disk, deletion: { at: 1, saved: null } }, true)?.backup, false);
});

test('a slow focus check cannot hide a failed ZIP download', async () => {
  const slow = Promise.withResolvers<'available'>();
  const click = Promise.withResolvers<'unavailable'>();
  let calls = 0;
  const checks = browserExtensionChecks(async ({ download }) => {
    calls++;
    if (download) return click.promise;
    return calls === 1 ? 'available' : slow.promise;
  });
  await checks.refresh();
  const focus = checks.refresh();
  const download = checks.download();
  assert.deepEqual(checks.state.get(), { status: 'available', downloading: true });
  void checks.refresh();
  void checks.download();
  assert.equal(calls, 3, 'neither focus nor a second click starts another request during a download');
  click.resolve('unavailable');
  await download;
  slow.resolve('available');
  await focus;
  assert.deepEqual(checks.state.get(), { status: 'unavailable', downloading: false });
  await checks.refresh();
  assert.equal(checks.state.get().status, 'available');
});

test('an empty host reply reports an unavailable download and later checks still detect an install', async () => {
  let installed = false;
  const checks = browserExtensionChecks(async () => installed ? 'detected' : undefined);
  await checks.refresh();
  assert.deepEqual(checks.state.get(), { status: 'unavailable', downloading: false });
  installed = true;
  await checks.refresh();
  assert.equal(checks.state.get().status, 'detected');
});

test('machine samples are not global limits', () => {
  const machine = { cpus: 4, memory: { used: 16 * 2 ** 20, total: 4 * 2 ** 30 } };
  const initial = { cpus: 4, memory: 4 * 2 ** 30, configured: false };
  assert.deepEqual(resourceUsage({ cpu: 0.01, machine }, initial), { cpu: '<0.1 cores', memory: '16 MB' });
  assert.deepEqual(resourceUsage({ cpu: 1, machine }), { cpu: '1.0 core', memory: '16 MB' });
  machine.memory.used = 0;
  assert.deepEqual(resourceUsage({ cpu: 0, machine }, null), { cpu: '0.0 cores', memory: '0 B' });
  const disk = { used: 12e6, size: 60e9, free: 4e9, configured: false };
  assert.equal(storageUsage(disk, true)?.amount, '12 MB');
  assert.equal(storageUsage({ ...disk, configured: true }, true)?.amount, '12 MB of 60 GB');
});

test('CPU and memory require opt-in, even at their initial values', () => {
  const limits = { cpus: 4, memory: 4 * 2 ** 30 };
  const initial = { ...limits, configured: false };
  assert.equal(limitDraft(initial).enabled, false);
  assert.equal(limitDraft(initial).changed, false);
  const first = limitDraft(initial, { enabled: true });
  assert.equal(first.changed, true);
  assert.equal(first.problem, undefined);
  assert.equal(first.value, '4096');
  assert.deepEqual(first.next, limits);
  assert.equal(limitDraft({ ...limits, configured: true }).changed, false);
  assert.equal(limitDraft(limits).changed, false);
  assert.equal(limitDraft(limits, { cores: 2 }).changed, true);
  assert.deepEqual(limitDraft(limits, { text: '1024' }).next, { cpus: 4, memory: 2 ** 30 });
  for (const text of ['0', '1023', '1024.5', '4097', '']) assert.ok(limitDraft(limits, { cores: 2, text }).problem);
  const invalid = limitDraft(limits, { text: '4096.0' });
  assert.equal(invalid.changed, true);
  assert.ok(invalid.problem);
  const clear = limitDraft(limits, { enabled: false, text: 'invalid' });
  assert.equal(clear.changed, true);
  assert.equal(clear.problem, undefined);
  assert.equal(clear.next, undefined);
});

test('disk limits can be set at the suggested size and cleared despite an invalid draft', () => {
  const disk = { configured: false, used: 1.5e9, free: 90e9, size: 120e9 };
  const off = diskDraft(disk);
  assert.equal(off.enabled, false);
  assert.equal(off.changed, false);
  const first = diskDraft(disk, { enabled: true });
  assert.equal(first.changed, true);
  assert.equal(first.next, 60e9);
  const explicit = { ...disk, configured: true, size: 60e9 };
  assert.equal(diskDraft(explicit).enabled, true);
  assert.equal(diskDraft(explicit).changed, false);
  assert.equal(diskDraft(explicit, { text: '2,5' }).next, 2.5e9);
  for (const text of ['0', '1', '', '1.1234567890', '1e3']) assert.ok(diskDraft(explicit, { text }).problem);
  const reset = diskDraft(explicit, { enabled: false, text: '1' });
  assert.equal(reset.changed, true);
  assert.equal(reset.next, undefined);
  assert.equal(reset.problem, undefined);
  assert.equal(diskDraft({ ...disk, most: 12.3e9 }, { enabled: true }).next, 12e9);
  assert.equal(diskDraft({ ...disk, used: 70.3e9 }, { enabled: true }).next, 71e9);
});

for (const separator of ['.', ',']) {
  test(`typing ${separator}05 after a saved 5 GB keeps the decimal separator through the zero`, () => {
    const disk = { configured: true, size: 5e9, used: 1e9, free: 4e9 };
    let edits = pendingDisk(disk, {});
    const values = [];
    for (const key of [separator, '0', '5']) {
      const text = diskDraft(disk, edits).value + key;
      edits = pendingDisk(disk, { ...edits, text });
      const draft = diskDraft(disk, edits);
      values.push(draft.value);
      if (key === '0') assert.equal(draft.changed, false);
    }
    assert.deepEqual(values, [`5${separator}`, `5${separator}0`, `5${separator}05`]);
    const draft = diskDraft(disk, edits);
    assert.equal(draft.changed, true);
    assert.equal(draft.problem, undefined);
    assert.equal(draft.next, 5_050_000_000);
    const saved = { ...disk, size: draft.next };
    assert.equal(diskDraft(saved).value, '5.05');
    assert.equal(diskDraft(saved).changed, false);
  });
}

test('equivalent disk text follows external changes while a different size waits for a match', () => {
  const disk = { configured: true, size: 5e9, used: 1e9, free: 4e9 };
  const other = { ...disk, size: 6e9 };
  const same = pendingDisk(disk, { text: '5,0' });
  assert.equal(diskDraft(other, same).value, '6');
  assert.equal(diskDraft({ ...disk, configured: false }, same).enabled, false);
  const pending = pendingDisk(other, { ...same, text: '5,05' });
  assert.equal(diskDraft(disk, pending).value, '5,05');
  const matched = pendingDisk({ ...disk, size: 5.05e9 }, pending);
  assert.equal(diskDraft(other, matched).value, '6');
  assert.equal(diskDraft(other, matched).changed, false);
});

test('a reset in another window leaves pending edits visible', () => {
  const budget = { cpus: 4, memory: 4 * 2 ** 30, configured: false };
  const draft = limitDraft(budget, { text: '2048' });
  assert.equal(draft.enabled, true);
  assert.equal(draft.changed, true);
  assert.equal(draft.value, '2048');
  assert.equal(limitDraft(budget, { cores: 2 }).enabled, true);
  assert.equal(limitDraft(budget, { enabled: false, text: '2048' }).changed, false);
  const disk = { configured: false, used: 1.5e9, free: 90e9, size: 120e9 };
  assert.equal(diskDraft(disk, { text: '10' }).enabled, true);
  assert.equal(diskDraft(disk, { text: '10', enabled: false }).changed, false);
});

test('reverting one field follows future updates to that field', () => {
  const old = { cpus: 2, memory: 2 ** 31, configured: true };
  const other = { ...old, cpus: 3 };
  const pending = pendingLimits(old, { cores: 2, text: '3072' });
  assert.deepEqual(limitDraft(other, pending).next, { cpus: 3, memory: 3 * 2 ** 30 });
  const cpu = pendingLimits(old, { cores: 1, text: '2048' });
  assert.deepEqual(limitDraft({ ...old, memory: 2 ** 30 }, cpu).next, { cpus: 1, memory: 2 ** 30 });
});

test('an external match retires the draft before the next policy change', () => {
  const old = { cpus: 2, memory: 2 ** 31, configured: true };
  const reset = { cpus: 4, memory: 2 ** 32, configured: false };
  const matched = pendingLimits(old, { enabled: true, cores: 2, text: '2048' });
  assert.equal(limitDraft(reset, matched).changed, false);
  const pending = pendingLimits(reset, { text: '4096' });
  assert.equal(limitDraft(reset, pending).enabled, true);
  const disk = { configured: true, used: 1e9, free: 20e9, size: 10e9 };
  const applied = pendingDisk(disk, { enabled: true, text: '10' });
  assert.equal(diskDraft({ ...disk, size: 15e9 }, applied).changed, false);
  const cleared = pendingDisk({ ...disk, configured: false }, { enabled: false, text: '8' });
  assert.equal(diskDraft(disk, cleared).changed, false);
});

test('a measured zero quota still shows the browser warning', () => {
  const disk = { configured: false, used: 0, free: 0, most: 0 };
  assert.equal(diskDraft(disk, { enabled: true }).note, 'Browser quota ≈ 0 B');
});

test('only a newer disk sample supersedes a confirmed write, even after an immediate revert', () => {
  const initial = { configured: false, used: 1e9, free: 59e9, size: 60e9 };
  const saved = { time: 22, space: { ...initial, configured: true, size: 20e9 } };
  assert.equal(diskAt(initial, 21, saved), saved.space);
  assert.equal(diskAt(initial, 22, saved), saved.space);
  assert.equal(diskAt(initial, 23, saved), initial);
  const reset = { time: 24, space: initial };
  assert.equal(diskAt(saved.space, 23, reset), initial);
  assert.equal(diskAt(saved.space, 25, reset), saved.space);
});
