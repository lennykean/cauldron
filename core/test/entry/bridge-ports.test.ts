// The real bridge with a container played by StubGossamer.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import { test } from 'node:test';
import { StubGossamer } from '../../../machine/src/gossamer-stub.ts';
import { Gateway } from '../../../machine/src/outside.ts';
import { BridgeWayOut } from '../../../machine/src/way-out-bridge.ts';
import { PAGE, TOKEN, missing, startBridge } from '../../../machine/test/bridge.ts';
import { Network } from '../../web/network.ts';

const PC = '127.0.0.1';

for (const withTcp of [false, true]) {
  test(`a busy UDP port on reconnect clears on UDP recovery${withTcp ? ' with TCP on the same port' : ''}`, { skip: missing, timeout: 15_000 }, async (t) => {
    const first = await startBridge();
    t.after(() => first.stop());
    const network = new Network();
    const gossamer = new StubGossamer();
    gossamer.addContainer('web', [{ network: 'app', address: '172.18.0.2', prefixLength: 16, gateway: '172.18.0.1', mac: '02:42:ac:12:00:02', names: [] }]);
    gossamer.program('web').receive(53, (data, reply) => reply(data));
    const refused = Promise.withResolvers<void>();
    const gateway = new Gateway(gossamer, {
      onPorts: (_, problems) => network.tellPorts(gateway.openPorts.list(), problems),
      onRefused: (refusal) => {
        network.refuse(refusal);
        refused.resolve();
      },
    });
    t.after(() => gateway.close());
    const lost = Promise.withResolvers<void>();
    let connected = Promise.withResolvers<void>();
    const way = new BridgeWayOut({
      url: first.url, token: TOKEN,
      open: (url) => new WebSocket(url, { headers: { origin: PAGE } } as never),
      onChange: (state) => {
        network.tell(state);
        if (state.status === 'on') {
          gateway.bridgeAnswers();
          connected.resolve();
        } else lost.resolve();
      },
    });
    t.after(() => way.close());
    gateway.bridge = way;
    await connected.promise;
    const visitor = dgram.createSocket('udp4');
    t.after(() => visitor.close());
    const free = await way.listenDatagrams({ address: PC, port: 0 }, () => {});
    const hostPort = free.port;
    free.close();
    const publish = (protocol: 'tcp' | 'udp') => gateway.openPorts.publish('web', [{ hostAddress: PC, containerPort: 53, hostPort, protocol, fixed: true }]);
    await publish('udp');
    assert.deepEqual(network.closedPorts(), {});
    await first.stop();
    await lost.promise;
    connected = Promise.withResolvers();
    const busy = dgram.createSocket('udp4');
    busy.bind(hostPort, PC);
    await once(busy, 'listening');
    try {
      const second = await startBridge([], { port: first.port });
      t.after(() => second.stop());
      await connected.promise;
      await refused.promise;
      const conflict = network.closedPorts();
      assert.equal(conflict.web?.length, 1);
      if (withTcp) {
        await publish('tcp');
        assert.equal(gateway.openPorts.list()[0]?.onThisPc, 'open');
        assert.deepEqual(network.closedPorts(), conflict, 'opening TCP cleared a UDP conflict');
      }
    } finally {
      busy.close();
      await once(busy, 'close');
    }
    gateway.openPorts.tryAgain();
    // The bridge answers in order, so the retry has its result by now.
    (await way.listen({ address: PC, port: 0 }, () => {})).close();
    visitor.send('back', hostPort, PC);
    const [answer] = await once(visitor, 'message');
    assert.equal(answer.toString(), 'back');
    assert.deepEqual(network.closedPorts(), {});
  });
}
