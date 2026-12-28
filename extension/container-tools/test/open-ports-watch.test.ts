import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { markPortClaimed, syncClaimedPorts, type ClaimedPorts } from '../src/port-policy.ts';

let known: ClaimedPorts = {};
let locked = new Set<string>();
let notices: string[] = [];
let errors: string[] = [];
let requests = 0;
let interruptFinishReply = false;
let committedDuringInterrupt = false;
let rejectNotice = false;
let noticeChoice: string | undefined;
let deferredNotice: { promise: Promise<string | undefined>; resolve: (v: string | undefined) => void; reject: (e: unknown) => void } | undefined;
let configAction: string | undefined;

(globalThis as Record<string, unknown>).__testVscode = {
  commands: {
    executeCommand: async (name: string, scope: string, arg: unknown, settled?: boolean, token?: string) => {
      if (name === '_cauldron.syncPortNotices') {
        const { next, pending } = syncClaimedPorts(known, arg as string[], Date.now());
        known = next;
        return pending;
      }
      if (name === '_cauldron.beginPortNotice') {
        const lockKey = `${scope}\0${String(arg)}`;
        if (locked.has(lockKey)) return false;
        const entry = Object.hasOwn(known, String(arg)) ? known[String(arg)] : undefined;
        if (entry === null || typeof entry === 'string') return false;
        locked.add(lockKey);
        return true;
      }
      if (name === '_cauldron.finishPortNotice') {
        const lockKey = `${scope}\0${String(arg)}`;
        if (settled) {
          known = markPortClaimed(known, String(arg), typeof token === 'string' ? token : undefined);
        }
        locked.delete(lockKey);
        if (interruptFinishReply && settled) {
          committedDuringInterrupt = true;
          await new Promise<never>(() => {});
        }
      }
      if (name === '_cauldron.unclaimPortNotice') {
        const key = String(arg);
        if (typeof settled === 'string' && Object.hasOwn(known, key) && known[key] === settled) {
          const next = { ...known };
          delete next[key];
          known = next;
        }
      }
      return undefined;
    },
  },
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) => {
        if (key === 'otherPortsAttributes' && configAction) return { onAutoForward: configAction };
        return fallback;
      },
    }),
  },
  window: {
    showInformationMessage: async (text: string) => {
      if (deferredNotice) {
        notices.push(text);
        return deferredNotice.promise;
      }
      if (rejectNotice) throw new Error('notice UI rejected');
      notices.push(text);
      return noticeChoice;
    },
    showErrorMessage: async (text: string) => {
      errors.push(text);
      return undefined;
    },
  },
};

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'vscode' && context.parentURL?.endsWith('/open-ports.ts')) {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export const commands = globalThis.__testVscode.commands; export const workspace = globalThis.__testVscode.workspace; export const window = globalThis.__testVscode.window;',
      };
    }
    return next(specifier, context);
  },
});

const { PortWatch } = await import('../src/open-ports.ts');
const port = { container: 'app', port: 5173, hostPort: 5173, openedBy: 'program' as const };
const ok = 'HTTP/1.1 200 OK\r\n\r\n';

async function runWatcher(slices: string[] | null, openPreview: () => Promise<void> = async () => {}): Promise<void> {
  const network = {
    async *follow({ signal }: { signal: AbortSignal }) {
      yield { ports: [port] };
      await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
    },
  };
  const connect = async (_c: string, _p: number, { signal }: { signal: AbortSignal }) => ({
    writable: new WritableStream({
      write(data) {
        if (!new TextDecoder().decode(data).startsWith('HEAD / ')) throw new Error('unexpected probe');
        requests++;
      },
    }),
    readable: new ReadableStream({
      start(controller) {
        if (slices === null) {
          signal.addEventListener('abort', () => controller.close(), { once: true });
          return;
        }
        for (const s of slices) controller.enqueue(new TextEncoder().encode(s));
        controller.close();
      },
    }),
  });
  const watch = new PortWatch({
    place: { container: 'app', name: 'demo', isEnvironment: false } as never,
    store: { getSnapshot: () => ({ containers: [] }) } as never,
    cauldron: { network, connect } as never,
    openPreview,
  });
  await turn();
  await turn();
  watch.dispose();
  await turn();
  await turn();
}

test('PortWatch delivers once across normal reload', async () => {
  known = {};
  locked = new Set();
  notices = [];
  requests = 0;
  await runWatcher([ok]);
  await runWatcher([ok]);
  assert.deepEqual(notices, ['Port 5173 open']);
  assert.equal(requests, 1);
});

test('PortWatch recognizes HTTP responses split across multiple stream chunks', async () => {
  for (const chunks of [[ok.slice(0, 2), ok.slice(2)], ['H', 'T', 'T', 'P', '/1.1 200 OK\r\n']]) {
    known = {};
    locked = new Set();
    notices = [];
    requests = 0;
    await runWatcher(chunks);
    assert.deepEqual(notices, ['Port 5173 open']);
  }
});

test('PortWatch recovers after a reload interrupts a slow first HTTP response', async () => {
  known = {};
  locked = new Set();
  notices = [];
  requests = 0;
  interruptFinishReply = false;
  // First window reloads while server is still compiling its first response (aborted before bytes arrive).
  await runWatcher(null);
  assert.deepEqual(notices, []);
  assert.deepEqual(known, {});
  // Replacement window probes and delivers the notice.
  await runWatcher([ok]);
  assert.deepEqual(notices, ['Port 5173 open']);
  assert.equal(requests, 2);
});

test('PortWatch dispatches notice before finishPortNotice reply so an interrupted reply neither drops nor duplicates it', async () => {
  known = {};
  locked = new Set();
  notices = [];
  requests = 0;
  interruptFinishReply = true;
  committedDuringInterrupt = false;
  try {
    await runWatcher([ok]);
    assert.equal(committedDuringInterrupt, true);
    assert.deepEqual(notices, ['Port 5173 open']);
    // Replacement window sees the settled port and does not send a second notice.
    interruptFinishReply = false;
    await runWatcher([ok]);
    assert.deepEqual(notices, ['Port 5173 open']);
    assert.equal(requests, 1);
  } finally {
    interruptFinishReply = false;
  }
});

test('page port-notice storage preserves newer in-memory state when writes fail while reads still succeed', async () => {
  const source = readFileSync(new URL('../page.ts', import.meta.url), 'utf8');
  const slice = source.slice(source.indexOf('const memoryPortNotices'), source.indexOf('function givePorts'));
  const makeHost = new Function(
    'navigator',
    'localStorage',
    'markPortClaimed',
    'syncClaimedPorts',
    `${stripTypeScriptTypes(slice)}\nreturn { syncPortNotices, beginPortNotice, finishPortNotice };`,
  );
  const data = new Map<string, string>();
  let failWrites = true;
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (failWrites) throw new Error('QuotaExceededError');
      data.set(k, v);
    },
    removeItem: (k: string) => data.delete(k),
  };
  const locks = { request: async (_k: string, fn: () => Promise<void>) => fn() };
  const host = makeHost({ locks }, storage, markPortClaimed, syncClaimedPorts);

  assert.deepEqual(host.syncPortNotices('demo', ['app/5173']), ['app/5173']);
  assert.equal(await host.beginPortNotice('demo', 'app/5173'), true);
  host.finishPortNotice('demo', 'app/5173', true);

  // Unchanged port + unrelated container appearing and disappearing while writes still throw must NOT re-queue app/5173.
  assert.deepEqual(host.syncPortNotices('demo', ['app/5173', 'other/4200']), ['other/4200']);
  assert.deepEqual(host.syncPortNotices('demo', ['app/5173']), []);
  assert.equal(await host.beginPortNotice('demo', 'app/5173'), false);

  // Once writes recover, the persisted state catches up cleanly.
  failWrites = false;
  assert.deepEqual(host.syncPortNotices('demo', ['app/5173']), []);
  assert.ok(data.get('cauldron.portNotices:demo')?.includes('app/5173'));
});

test('rejected openPreview and rejected showInformationMessage release claim, surface error while live, and avoid unhandled rejections', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    // 1. Rejected explicit openPreview must NOT mark the port delivered, must release the lock, and must surface an error.
    known = {};
    locked = new Set();
    notices = [];
    errors = [];
    requests = 0;
    configAction = 'openPreview';
    await runWatcher([ok], async () => {
      throw new Error('preview boom');
    });
    assert.deepEqual(known, {}, 'failed openPreview must not be recorded as delivered');
    assert.equal(locked.size, 0, 'lock must be released on failed openPreview');
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /preview boom/);

    // 2. Deferred rejection of showInformationMessage AFTER finish(true) reverses the claim, reports the error,
    //    and leaves zero unhandled rejections (without relying on timing races).
    known = {};
    locked = new Set();
    notices = [];
    errors = [];
    configAction = undefined;
    rejectNotice = false;
    deferredNotice = Promise.withResolvers<string | undefined>();
    const network = {
      async *follow({ signal }: { signal: AbortSignal }) {
        yield { ports: [port] };
        await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
      },
    };
    const connect = async () => ({
      writable: new WritableStream({ write() { requests++; } }),
      readable: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(ok));
          controller.close();
        },
      }),
    });
    const watch = new PortWatch({
      place: { container: 'app', name: 'demo', isEnvironment: false } as never,
      store: { getSnapshot: () => ({ containers: [] }) } as never,
      cauldron: { network, connect } as never,
      openPreview: async () => {},
    });
    await turn();
    await turn();
    // Claim was recorded and lock was released while toast is still pending (never held for the user).
    assert.equal(Object.hasOwn(known, 'app/5173'), true);
    assert.equal(locked.size, 0, 'lock must not be held while waiting for the person to click');
    // Now reject the deferred toast after finish(true) has already completed.
    deferredNotice.reject(new Error('deferred notice rejection'));
    await turn();
    await turn();
    assert.deepEqual(known, {}, 'deferred rejection after finish must reverse its own claim');
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /deferred notice rejection/);
    watch.dispose();
    await turn();

    // 3. Deferred rejection arriving AFTER a newer notice was settled must NOT clear the newer notice's claim.
    known = {};
    locked = new Set();
    notices = [];
    errors = [];
    const oldDeferred = Promise.withResolvers<string | undefined>();
    deferredNotice = oldDeferred;
    const watchOld = new PortWatch({
      place: { container: 'app', name: 'demo', isEnvironment: false } as never,
      store: { getSnapshot: () => ({ containers: [] }) } as never,
      cauldron: { network, connect } as never,
      openPreview: async () => {},
    });
    await turn();
    await turn();
    assert.equal(Object.hasOwn(known, 'app/5173'), true);
    // Simulate a newer settlement for the same port (e.g., after a restart) with a new token in shared state.
    known = markPortClaimed(known, 'app/5173', 'newer-token');
    oldDeferred.reject(new Error('stale old rejection'));
    await turn();
    await turn();
    assert.equal(known['app/5173'], 'newer-token', 'stale rejection must never clear a newer notice');
    watchOld.dispose();
    await turn();

    // 4. Pending click resolved later (after lock is already released) opens preview cleanly.
    known = {};
    locked = new Set();
    notices = [];
    errors = [];
    let openedCount = 0;
    const clickDeferred = Promise.withResolvers<string | undefined>();
    deferredNotice = clickDeferred;
    const watchClick = new PortWatch({
      place: { container: 'app', name: 'demo', isEnvironment: false } as never,
      store: { getSnapshot: () => ({ containers: [] }) } as never,
      cauldron: { network, connect } as never,
      openPreview: async () => { openedCount++; },
    });
    await turn();
    await turn();
    assert.equal(locked.size, 0, 'lock must already be released before user clicks');
    clickDeferred.resolve('Open Preview');
    await turn();
    await turn();
    assert.equal(openedCount, 1);
    watchClick.dispose();
    await turn();

    // 5. Clicking Open Preview when openPreview rejects surfaces an error without unhandled rejection.
    known = {};
    locked = new Set();
    notices = [];
    errors = [];
    deferredNotice = undefined;
    rejectNotice = false;
    noticeChoice = 'Open Preview';
    await runWatcher([ok], async () => {
      throw new Error('click preview failed');
    });
    assert.deepEqual(notices, ['Port 5173 open']);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /click preview failed/);
    assert.deepEqual(unhandled, []);
  } finally {
    configAction = undefined;
    deferredNotice = undefined;
    rejectNotice = false;
    noticeChoice = undefined;
    process.off('unhandledRejection', onUnhandled);
  }
});

test('two independent page.ts windows sharing localStorage reject stale cross-window unclaim without clearing newer deliveries', async () => {
  const policySource = readFileSync(new URL('../src/port-policy.ts', import.meta.url), 'utf8');
  const pageSource = readFileSync(new URL('../page.ts', import.meta.url), 'utf8');
  const slice = (body: string, start: string, end: string) => {
    const a = body.indexOf(start);
    const b = body.indexOf(end, a + 1);
    assert.ok(a >= 0 && b > a);
    return body.slice(a, b);
  };
  const helpers = slice(policySource, 'export const PORT_NOTICE_GRACE_MS', '/**\n * Updates claimed').replaceAll('export ', '');
  const state = slice(pageSource, 'const memoryPortNotices', 'function givePorts');
  const js = stripTypeScriptTypes(`${helpers}\n${state}\n;({ syncPortNotices, beginPortNotice, finishPortNotice, unclaimPortNotice })`);

  interface PagePortState {
    syncPortNotices(scope: string, active: readonly string[]): string[];
    beginPortNotice(scope: string, key: string): Promise<boolean>;
    finishPortNotice(scope: string, key: string, settled: boolean, token?: string): void;
    unclaimPortNotice(scope: string, key: string, token: string): void;
  }

  const scope = 'env:demo';
  const key = 'app/5173';
  const store = new Map<string, string>();
  let now = 100_000;
  let failWrites = false;
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (failWrites) throw new Error('QuotaExceededError');
      store.set(k, v);
    },
    removeItem: (k: string) => {
      if (failWrites) throw new Error('QuotaExceededError');
      store.delete(k);
    },
  };
  const locks = { request: (_name: string, action: () => unknown) => Promise.resolve().then(action) };
  const makeWindow = (): PagePortState => {
    const raw = runInNewContext(js, { localStorage: storage, Date: { now: () => now }, navigator: { locks } }) as PagePortState;
    return {
      syncPortNotices: (s, active) => Array.from(raw.syncPortNotices(s, active)),
      beginPortNotice: (s, k) => raw.beginPortNotice(s, k),
      finishPortNotice: (s, k, settled, token) => raw.finishPortNotice(s, k, settled, token),
      unclaimPortNotice: (s, k, token) => raw.unclaimPortNotice(s, k, token),
    };
  };

  // 1. Window A settles 'old', server stops >30 s, Window B settles 'new', A sees 'new', then A's stale 'old' rejects.
  const winA = makeWindow();
  const winB = makeWindow();
  assert.deepEqual(winA.syncPortNotices(scope, [key]), [key]);
  assert.equal(await winA.beginPortNotice(scope, key), true);
  winA.finishPortNotice(scope, key, true, 'old');
  assert.deepEqual(winB.syncPortNotices(scope, [key]), []);

  now += 100;
  winA.syncPortNotices(scope, []);
  winB.syncPortNotices(scope, []);
  now += 31_000;
  assert.deepEqual(winB.syncPortNotices(scope, [key]), [key]);
  assert.equal(await winB.beginPortNotice(scope, key), true);
  winB.finishPortNotice(scope, key, true, 'new');
  assert.deepEqual(winA.syncPortNotices(scope, [key]), []);

  winA.unclaimPortNotice(scope, key, 'old');
  assert.deepEqual(winB.syncPortNotices(scope, [key]), []);
  assert.equal(await winB.beginPortNotice(scope, key), false);

  // 2. Same cross-window stale rejection when Window B settled with no token (e.g. openPreview / silent).
  now += 100;
  winB.syncPortNotices(scope, []);
  now += 31_000;
  assert.deepEqual(winB.syncPortNotices(scope, [key]), [key]);
  assert.equal(await winB.beginPortNotice(scope, key), true);
  winB.finishPortNotice(scope, key, true);
  winB.unclaimPortNotice(scope, key, 'new');
  assert.deepEqual(winA.syncPortNotices(scope, [key]), []);
  assert.equal(await winA.beginPortNotice(scope, key), false);

  // 3. Legacy array record ["app/5173"] is still treated as active settled across windows.
  store.set(`cauldron.portNotices:${scope}`, JSON.stringify([key]));
  const winC = makeWindow();
  assert.deepEqual(winC.syncPortNotices(scope, [key]), []);
  assert.equal(await winC.beginPortNotice(scope, key), false);

  // 4. Failed-write recovery reconciliation with two ports across BOTH orders (unclaim-then-sync and sync-then-unclaim),
  //    verifying A, B, and a fresh window C all agree after subsequent polling without losing B's valid records.
  const key2 = 'api/3000';
  for (const order of ['unclaim-then-sync', 'sync-then-unclaim'] as const) {
    store.clear();
    const winFail = makeWindow();
    const winOther = makeWindow();
    failWrites = true;
    assert.deepEqual(winFail.syncPortNotices(scope, [key]), [key]);
    assert.equal(await winFail.beginPortNotice(scope, key), true);
    winFail.finishPortNotice(scope, key, true, 'mem-old');
    assert.deepEqual(winFail.syncPortNotices(scope, [key]), []);

    // Storage recovers and Window B delivers both ports.
    failWrites = false;
    assert.deepEqual(winOther.syncPortNotices(scope, [key, key2]), [key, key2]);
    assert.equal(await winOther.beginPortNotice(scope, key), true);
    winOther.finishPortNotice(scope, key, true, 'shared-new');
    assert.equal(await winOther.beginPortNotice(scope, key2), true);
    winOther.finishPortNotice(scope, key2, true, 'shared-api');

    if (order === 'unclaim-then-sync') {
      winFail.unclaimPortNotice(scope, key, 'mem-old');
      assert.deepEqual(winFail.syncPortNotices(scope, [key, key2]), [], `${order}: A sync must reconcile recovered storage`);
    } else {
      assert.deepEqual(winFail.syncPortNotices(scope, [key, key2]), [], `${order}: A sync before rejection must keep B's newer token`);
      winFail.unclaimPortNotice(scope, key, 'mem-old');
    }

    // Subsequent polling by A, B, and a fresh window C must all agree that both ports remain settled with B's tokens.
    const winFresh = makeWindow();
    for (const [label, win] of [['A', winFail], ['B', winOther], ['C', winFresh]] as const) {
      assert.deepEqual(win.syncPortNotices(scope, [key, key2]), [], `${order}: ${label} must not see delivered ports as pending`);
      assert.equal(await win.beginPortNotice(scope, key), false, `${order}: ${label} must not reclaim ${key}`);
      assert.equal(await win.beginPortNotice(scope, key2), false, `${order}: ${label} must not reclaim ${key2}`);
    }
    const persisted = JSON.parse(store.get(`cauldron.portNotices:${scope}`) ?? '{}');
    assert.deepEqual(persisted, { [key]: 'shared-new', [key2]: 'shared-api' }, `${order}: shared storage must preserve both B tokens`);
  }

  // 5. Failed-write recovery when B delivered only key2 (not key1): A's sync preserves both, then A's unclaim clears only key1.
  store.clear();
  const winFailOnly = makeWindow();
  const winOtherKey2 = makeWindow();
  failWrites = true;
  assert.deepEqual(winFailOnly.syncPortNotices(scope, [key]), [key]);
  assert.equal(await winFailOnly.beginPortNotice(scope, key), true);
  winFailOnly.finishPortNotice(scope, key, true, 'mem-only');
  failWrites = false;
  assert.deepEqual(winOtherKey2.syncPortNotices(scope, [key2]), [key2]);
  assert.equal(await winOtherKey2.beginPortNotice(scope, key2), true);
  winOtherKey2.finishPortNotice(scope, key2, true, 'shared-api-only');
  assert.deepEqual(winFailOnly.syncPortNotices(scope, [key, key2]), []);
  winFailOnly.unclaimPortNotice(scope, key, 'mem-only');
  const winFreshAfter = makeWindow();
  assert.deepEqual(winFreshAfter.syncPortNotices(scope, [key, key2]), [key]);
  assert.equal(await winFreshAfter.beginPortNotice(scope, key2), false);

  // 6. Inverse write failure: A persists token(s), then writes fail (removeItem on single key, setItem quota on two keys)
  //    during unclaim of A's rejected token; A must still be able to retry while writes fail, and reconcile cleanly when B delivers after recovery.
  for (const mode of ['single-removeItem', 'two-key-setItem'] as const) {
    store.clear();
    const winInvA = makeWindow();
    const winInvB = makeWindow();
    failWrites = false;
    const keys = mode === 'single-removeItem' ? [key] : [key, key2];
    assert.deepEqual(winInvA.syncPortNotices(scope, keys), keys);
    assert.equal(await winInvA.beginPortNotice(scope, key), true);
    winInvA.finishPortNotice(scope, key, true, 'persisted-a');
    if (mode === 'two-key-setItem') {
      assert.equal(await winInvA.beginPortNotice(scope, key2), true);
      winInvA.finishPortNotice(scope, key2, true, 'persisted-api');
    }

    // Writes start failing while reads still return the stale persisted record.
    failWrites = true;
    winInvA.unclaimPortNotice(scope, key, 'persisted-a');
    // Across later polls while writes fail, A sees key as pending (and key2 stays settled in two-key mode).
    assert.deepEqual(winInvA.syncPortNotices(scope, keys), [key], `${mode}: A must retry unclaimed key despite stale storage`);
    assert.equal(await winInvA.beginPortNotice(scope, key), true, `${mode}: A must acquire lock for retry`);
    winInvA.finishPortNotice(scope, key, false);
    if (mode === 'two-key-setItem') {
      assert.equal(await winInvA.beginPortNotice(scope, key2), false, `${mode}: untouched key2 must stay settled`);
    }

    // Storage recovers and Window B delivers a new token for key.
    failWrites = false;
    store.set(`cauldron.portNotices:${scope}`, JSON.stringify(mode === 'single-removeItem' ? { [key]: 'b-recovered' } : { [key]: 'b-recovered', [key2]: 'persisted-api' }));
    const winInvC = makeWindow();
    for (const [label, win] of [['A', winInvA], ['B', winInvB], ['C', winInvC]] as const) {
      assert.deepEqual(win.syncPortNotices(scope, keys), [], `${mode}: ${label} must reconcile B's recovery token`);
      assert.equal(await win.beginPortNotice(scope, key), false, `${mode}: ${label} must not re-notify after B delivered`);
    }
    const expected = mode === 'single-removeItem' ? { [key]: 'b-recovered' } : { [key]: 'b-recovered', [key2]: 'persisted-api' };
    assert.deepEqual(JSON.parse(store.get(`cauldron.portNotices:${scope}`) ?? '{}'), expected);
  }

  // 7. Already persisted port closes for > 30 s while writes fail (grace period unchanged): A must honor 30 s grace,
  //    then allow re-notification after > 30 s despite the stale persisted token in localStorage.
  store.clear();
  const winCloseA = makeWindow();
  failWrites = false;
  assert.deepEqual(winCloseA.syncPortNotices(scope, [key]), [key]);
  assert.equal(await winCloseA.beginPortNotice(scope, key), true);
  winCloseA.finishPortNotice(scope, key, true, 'persisted-before-close');

  failWrites = true;
  now += 100;
  assert.deepEqual(winCloseA.syncPortNotices(scope, []), []);
  // Within 30 s grace while writes fail: still tracked as closed, reopening inside grace does not re-notify.
  now += 5_000;
  assert.deepEqual(winCloseA.syncPortNotices(scope, []), []);
  // Past 30 s grace while writes fail: stale persisted token must not block re-notification.
  now += 26_000;
  assert.deepEqual(winCloseA.syncPortNotices(scope, [key]), [key]);
  assert.equal(await winCloseA.beginPortNotice(scope, key), true);
  winCloseA.finishPortNotice(scope, key, true, 'retry-after-close');
  assert.deepEqual(winCloseA.syncPortNotices(scope, [key]), []);
  // Recovery flushes A's newer token cleanly.
  failWrites = false;
  assert.deepEqual(winCloseA.syncPortNotices(scope, [key]), []);
  assert.deepEqual(JSON.parse(store.get(`cauldron.portNotices:${scope}`) ?? '{}'), { [key]: 'retry-after-close' });
});
