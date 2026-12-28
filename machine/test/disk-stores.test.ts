import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { combineStoreErrors, DiskStores } from '../src/disk-stores.ts';
import type { OpenStore } from '../src/stores.ts';

function fakeStore(
  content: string,
  options: { failSizeOnCall?: number; failClose?: string } = {},
): { store: OpenStore; getClosed: () => number; getSizeCalls: () => number } {
  const bytes = new TextEncoder().encode(content);
  let closed = 0;
  let sizeCalls = 0;
  return {
    getClosed: () => closed,
    getSizeCalls: () => sizeCalls,
    store: {
      size() {
        sizeCalls++;
        if (closed > 0) throw new Error('store is closed');
        if (options.failSizeOnCall === sizeCalls) throw new Error(`size failed on call ${sizeCalls}`);
        return bytes.byteLength;
      },
      read(to, at) {
        if (closed > 0) throw new Error('store is closed');
        const slice = bytes.subarray(at, at + to.length);
        to.set(slice);
        return slice.length;
      },
      write() {
        if (closed > 0) throw new Error('store is closed');
      },
      resize() {
        if (closed > 0) throw new Error('store is closed');
      },
      flush() {
        if (closed > 0) throw new Error('store is closed');
      },
      close() {
        closed++;
        if (options.failClose) throw new Error(options.failClose);
      },
    },
  };
}

describe('DiskStores', () => {
  it('shares one read-only layer handle across distinct store numbers and closes on last close', () => {
    const stores = new DiskStores();
    const layer = 'layer-4cffbe41acb6fd5735268254f21c1eeb117d31c86060b36cff953d3edbc0e48a.tar';
    const host = fakeStore('immutable-layer-bytes');

    assert.equal(stores.isPrepared(layer, 'read'), false);
    stores.markPrepared(layer, 'read', host.store);
    assert.equal(stores.isPrepared(layer, 'read'), true);

    assert.equal(stores.open(3, layer, 'read'), 21);
    assert.equal(stores.isPrepared(layer, 'read'), true);
    assert.equal(stores.open(13, layer, 'read'), 21);
    assert.equal(host.getClosed(), 0);

    const buf1 = new Uint8Array(21);
    assert.equal(stores.get(3).read(buf1, 0), 21);
    assert.equal(new TextDecoder().decode(buf1), 'immutable-layer-bytes');

    assert.throws(() => stores.get(3).write(new Uint8Array(1), 0), /read-only/);
    assert.throws(() => stores.get(3).resize(0), /read-only/);
    assert.throws(() => stores.get(3).flush(), /read-only/);

    stores.close(3);
    assert.equal(host.getClosed(), 0);
    assert.throws(() => stores.get(3), /not open/);
    const buf2 = new Uint8Array(21);
    assert.equal(stores.get(13).read(buf2, 0), 21);
    assert.equal(new TextDecoder().decode(buf2), 'immutable-layer-bytes');

    stores.close(13);
    assert.equal(host.getClosed(), 1);
    assert.equal(stores.isPrepared(layer, 'read'), false);
  });

  it('allows immediate retry of a partially completed two-layer reopen without inflating refs or breaking peers', () => {
    const stores = new DiskStores();
    const upper = 'layer-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.tar';
    const base = 'layer-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.tar';
    const peerUpper = fakeStore('upper-layer');
    const baseFail = fakeStore('base-layer', { failSizeOnCall: 1 });
    const baseOk = fakeStore('base-layer');

    // Surviving peer already holds upper at store 5.
    stores.markPrepared(upper, 'read', peerUpper.store);
    assert.equal(stores.open(5, upper, 'read'), 11);

    // First image reopen binds store 0 to upper, then fails size() on base at store 1.
    assert.equal(stores.isPrepared(upper, 'read'), true);
    stores.markPrepared(base, 'read', baseFail.store);
    assert.equal(stores.open(0, upper, 'read'), 11);
    assert.throws(() => stores.open(1, base, 'read'), /size failed on call 1/);
    assert.equal(baseFail.getClosed(), 1);
    stores.discardPrepared();

    // Retry reopens store 0 with the exact same immutable layer without bumping refs, then opens store 1.
    assert.equal(stores.isPrepared(upper, 'read'), true);
    stores.markPrepared(base, 'read', baseOk.store);
    assert.equal(stores.open(0, upper, 'read'), 11);
    assert.equal(stores.open(1, base, 'read'), 10);

    // Conflicting store number bindings are still rejected strictly.
    assert.throws(() => stores.open(0, base, 'read'), /Store 0 is already open/);
    const otherData = fakeStore('writable');
    stores.markPrepared('container-x.data', 'change', otherData.store);
    assert.throws(() => stores.open(0, 'container-x.data', 'change'), /Store 0 is already open/);
    stores.discardPrepared();
    assert.equal(otherData.getClosed(), 1);

    // Closing stores 0 and 1 closes base once and leaves peer store 5 open and readable.
    stores.close(0);
    stores.close(1);
    assert.equal(baseOk.getClosed(), 1);
    assert.equal(peerUpper.getClosed(), 0);
    const buf = new Uint8Array(11);
    assert.equal(stores.get(5).read(buf, 0), 11);
    assert.equal(new TextDecoder().decode(buf), 'upper-layer');

    // Closing final peer store 5 closes upper exactly once (proving retry did not inflate refs).
    stores.close(5);
    assert.equal(peerUpper.getClosed(), 1);
    assert.equal(stores.isPrepared(upper, 'read'), false);
  });

  it('keeps the first shared layer handle usable when a second size read fails', () => {
    const stores = new DiskStores();
    const layer = 'layer-11223344556677889900aabbccddeeff.tar';
    const host = fakeStore('shared-bytes', { failSizeOnCall: 2 });

    stores.markPrepared(layer, 'read', host.store);
    assert.equal(stores.open(3, layer, 'read'), 12);
    assert.throws(() => stores.open(13, layer, 'read'), /size failed on call 2/);
    assert.equal(host.getClosed(), 0);
    assert.throws(() => stores.get(13), /not open/);

    const buf = new Uint8Array(12);
    assert.equal(stores.get(3).read(buf, 0), 12);
    assert.equal(new TextDecoder().decode(buf), 'shared-bytes');
    assert.equal(stores.isPrepared(layer, 'read'), true);

    stores.close(3);
    assert.equal(host.getClosed(), 1);
    assert.equal(stores.isPrepared(layer, 'read'), false);
  });

  it('treats repeated close on a shared read-only view as idempotent without closing peer stores', () => {
    const stores = new DiskStores();
    const layer = 'layer-aabbccddeeff00112233445566778899.tar';
    const host = fakeStore('multi-close-bytes');

    stores.markPrepared(layer, 'read', host.store);
    assert.equal(stores.open(3, layer, 'read'), 17);
    assert.equal(stores.open(13, layer, 'read'), 17);

    const view3 = stores.get(3);
    view3.close();
    view3.close();
    assert.equal(host.getClosed(), 0);

    stores.close(3);
    assert.throws(() => stores.close(3), /not open/);
    assert.equal(host.getClosed(), 0);

    const buf = new Uint8Array(17);
    assert.equal(stores.get(13).read(buf, 0), 17);
    assert.equal(new TextDecoder().decode(buf), 'multi-close-bytes');

    stores.close(13);
    assert.equal(host.getClosed(), 1);
  });

  it('closes all siblings and each backing handle at most once when host close throws', () => {
    const stores = new DiskStores();
    const layerA = 'layer-11111111111111111111111111111111.tar';
    const layerB = 'layer-22222222222222222222222222222222.tar';
    const hostA = fakeStore('aaa', { failClose: 'close A failed' });
    const hostB = fakeStore('bbb');
    const hostData = fakeStore('ccc', { failClose: 'close data failed' });

    // Single close throwing still drops the store number and closes backing handle at most once.
    stores.markPrepared('container-single.data', 'change', hostData.store);
    assert.equal(stores.open(1, 'container-single.data', 'change'), 3);
    assert.throws(() => stores.close(1), /close data failed/);
    assert.throws(() => stores.get(1), /not open/);
    assert.equal(hostData.getClosed(), 1);

    // closeAll visits sibling hostB even when shared hostA throws, and closes hostA only once.
    stores.markPrepared(layerA, 'read', hostA.store);
    stores.markPrepared(layerB, 'read', hostB.store);
    assert.equal(stores.open(2, layerA, 'read'), 3);
    assert.equal(stores.open(3, layerA, 'read'), 3);
    assert.equal(stores.open(4, layerB, 'read'), 3);
    assert.throws(() => stores.closeAll(), /close A failed/);
    assert.equal(hostA.getClosed(), 1);
    assert.equal(hostB.getClosed(), 1);
    assert.equal(stores.size, 0);
    assert.equal(stores.isPrepared(layerA, 'read'), false);

    // discardPrepared visits all prepared siblings even when the first throws.
    const prepFail = fakeStore('p1', { failClose: 'prep close failed' });
    const prepOk = fakeStore('p2');
    stores.markPrepared('container-p1.data', 'change', prepFail.store);
    stores.markPrepared('container-p2.data', 'change', prepOk.store);
    assert.throws(() => stores.discardPrepared(), /prep close failed/);
    assert.equal(prepFail.getClosed(), 1);
    assert.equal(prepOk.getClosed(), 1);
    assert.equal(stores.isPrepared('container-p1.data', 'change'), false);
    assert.equal(stores.isPrepared('container-p2.data', 'change'), false);
  });

  it('keeps writable and non-layer read-only stores exclusive and rejects cross-mode or duplicate opens', () => {
    const stores = new DiskStores();
    const data = 'container-abc.data';
    const host = fakeStore('writable');

    stores.markPrepared(data, 'change', host.store);
    assert.equal(stores.open(2, data, 'change'), 8);
    assert.throws(() => stores.open(9, data, 'change'), /was not prepared/);
    assert.throws(() => stores.open(2, data, 'change'), /Store 2 is already open/);

    const host2 = fakeStore('other');
    stores.markPrepared('container-other.data', 'change', host2.store);
    assert.throws(() => stores.open(2, 'container-other.data', 'change'), /already open/);
    stores.discardPrepared();
    assert.equal(host2.getClosed(), 1);

    const layer = 'layer-deadbeef0123456789abcdef.tar';
    const ro = fakeStore('ro');
    stores.markPrepared(layer, 'read', ro.store);
    assert.throws(() => stores.isPrepared(layer, 'change'), /prepared for read, not change/);
    assert.equal(stores.open(4, layer, 'read'), 2);
    const rw = fakeStore('rw');
    stores.markPrepared(layer, 'change', rw.store);
    assert.throws(() => stores.open(5, layer, 'change'), /already open read-only/);
    stores.discardPrepared();
    assert.equal(rw.getClosed(), 1);

    const nonLayerNames = ['volume-recovery.data', 'container-recovery.data', 'volume-recovery.index'];
    const nonLayerHosts: Array<{ getClosed: () => number }> = [];
    let storeNum = 6;
    for (const name of nonLayerNames) {
      const recHost = fakeStore(`read-${name}`);
      nonLayerHosts.push(recHost);
      stores.markPrepared(name, 'read', recHost.store);
      assert.equal(stores.open(storeNum, name, 'read'), `read-${name}`.length);
      assert.equal(stores.isPrepared(name, 'read'), false);
      assert.throws(() => stores.open(storeNum + 10, name, 'read'), /was not prepared/);
      assert.throws(() => stores.open(storeNum, name, 'read'), /already open/);
      storeNum++;
    }

    const brokenLayer = 'layer-0011223344556677.tar';
    const brokenHost = fakeStore('broken', { failSizeOnCall: 1 });
    stores.markPrepared(brokenLayer, 'read', brokenHost.store);
    assert.throws(() => stores.open(20, brokenLayer, 'read'), /size failed on call 1/);
    assert.equal(brokenHost.getClosed(), 1);
    assert.equal(stores.isPrepared(brokenLayer, 'read'), false);

    stores.closeAll();
    assert.equal(host.getClosed(), 1);
    assert.equal(ro.getClosed(), 1);
    for (const recHost of nonLayerHosts) assert.equal(recHost.getClosed(), 1);
  });

  it('cleans up cleanly after a permanent partial two-layer reopen failure without breaking surviving peers', () => {
    const stores = new DiskStores();
    const upper = 'layer-cccccccccccccccccccccccccccccccc.tar';
    const base = 'layer-dddddddddddddddddddddddddddddddd.tar';
    const upperHost = fakeStore('upper-permanent');
    const baseFail1 = fakeStore('base-permanent', { failSizeOnCall: 1 });
    const baseFail2 = fakeStore('base-permanent', { failSizeOnCall: 1 });

    // Surviving peer holds upper at store 5.
    stores.markPrepared(upper, 'read', upperHost.store);
    assert.equal(stores.open(5, upper, 'read'), 15);

    // Attempt 1: binds store 0 to upper, then fails permanently on base at store 1.
    stores.markPrepared(base, 'read', baseFail1.store);
    assert.equal(stores.open(0, upper, 'read'), 15);
    assert.throws(() => stores.open(1, base, 'read'), /size failed on call 1/);
    assert.equal(baseFail1.getClosed(), 1);
    stores.discardPrepared();

    // Attempt 2 (retry): reuses store 0 without inflating refs, base fails permanently again.
    stores.markPrepared(base, 'read', baseFail2.store);
    assert.equal(stores.open(0, upper, 'read'), 15);
    assert.throws(() => stores.open(1, base, 'read'), /size failed on call 1/);
    assert.equal(baseFail2.getClosed(), 1);
    stores.discardPrepared();

    // Surviving peer store 5 remains readable before shutdown.
    const buf = new Uint8Array(15);
    assert.equal(stores.get(5).read(buf, 0), 15);
    assert.equal(new TextDecoder().decode(buf), 'upper-permanent');

    // Final closeAll cleanly releases store 0 and peer store 5, closing backing handle once.
    stores.closeAll();
    assert.equal(upperHost.getClosed(), 1);
    assert.equal(stores.size, 0);
    assert.equal(stores.isPrepared(upper, 'read'), false);
    assert.equal(stores.isPrepared(base, 'read'), false);
  });

  it('preserves original operation error and retains both causes when cleanup also fails', () => {
    const stores = new DiskStores();
    const layer = 'layer-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee.tar';

    // 1. open() size failure + newly created backing close failure retains both causes.
    const doubleFail = fakeStore('broken', { failSizeOnCall: 1, failClose: 'backing close failed' });
    stores.markPrepared(layer, 'read', doubleFail.store);
    assert.throws(
      () => stores.open(10, layer, 'read'),
      (err: unknown) => {
        assert.ok(err instanceof AggregateError);
        assert.match(err.message, /size failed on call 1/);
        assert.match(err.message, /backing close failed/);
        assert.equal((err.cause as Error).message, 'size failed on call 1');
        assert.equal(err.errors.length, 2);
        return true;
      },
    );
    assert.equal(doubleFail.getClosed(), 1);
    assert.equal(stores.isPrepared(layer, 'read'), false);

    // 2. markPrepared() access mismatch + duplicate close failure retains both causes.
    const kept = fakeStore('kept');
    const dupFail = fakeStore('dup', { failClose: 'dup close failed' });
    stores.markPrepared('container-dup.data', 'read', kept.store);
    assert.throws(
      () => stores.markPrepared('container-dup.data', 'change', dupFail.store),
      (err: unknown) => {
        assert.ok(err instanceof AggregateError);
        assert.match(err.message, /prepared for read, not change/);
        assert.match(err.message, /dup close failed/);
        assert.match((err.cause as Error).message, /prepared for read, not change/);
        return true;
      },
    );
    assert.equal(dupFail.getClosed(), 1);
    stores.discardPrepared();
    assert.equal(kept.getClosed(), 1);

    // 3. closeAll() with two throwing siblings and one healthy sibling visits all three and retains both causes.
    const s1 = fakeStore('s1', { failClose: 'sibling 1 close failed' });
    const s2 = fakeStore('s2');
    const s3 = fakeStore('s3', { failClose: 'sibling 3 close failed' });
    stores.markPrepared('container-s1.data', 'change', s1.store);
    stores.markPrepared('container-s2.data', 'change', s2.store);
    stores.markPrepared('container-s3.data', 'change', s3.store);
    assert.equal(stores.open(1, 'container-s1.data', 'change'), 2);
    assert.equal(stores.open(2, 'container-s2.data', 'change'), 2);
    assert.equal(stores.open(3, 'container-s3.data', 'change'), 2);
    assert.throws(
      () => stores.closeAll(),
      (err: unknown) => {
        assert.ok(err instanceof AggregateError);
        assert.match(err.message, /sibling 1 close failed/);
        assert.match(err.message, /sibling 3 close failed/);
        assert.equal((err.cause as Error).message, 'sibling 1 close failed');
        return true;
      },
    );
    assert.equal(s1.getClosed(), 1);
    assert.equal(s2.getClosed(), 1);
    assert.equal(s3.getClosed(), 1);

    // 4. Receiver cleanup helper (#callWhenOpen finally pattern) preserves original operation error over discardPrepared error.
    const p1 = fakeStore('p1', { failClose: 'discard close failed' });
    const p2 = fakeStore('p2');
    stores.markPrepared('container-p1.data', 'change', p1.store);
    stores.markPrepared('container-p2.data', 'change', p2.store);
    const opError = new Error('kernel open failed');
    assert.throws(
      () => {
        let operationError: unknown;
        let hasOperationError = false;
        try {
          throw opError;
        } catch (error) {
          operationError = error;
          hasOperationError = true;
          throw error;
        } finally {
          try {
            stores.discardPrepared();
          } catch (cleanupError) {
            if (hasOperationError) throw combineStoreErrors(operationError, cleanupError);
            throw cleanupError;
          }
        }
      },
      (err: unknown) => {
        assert.ok(err instanceof AggregateError);
        assert.equal(err.cause, opError);
        assert.match(err.message, /kernel open failed/);
        assert.match(err.message, /discard close failed/);
        return true;
      },
    );
    assert.equal(p1.getClosed(), 1);
    assert.equal(p2.getClosed(), 1);
  });
});
