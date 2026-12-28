import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridgeCommand, installedBridgeCommand, installedBridgePath, readBridgeAddress } from '@cauldron/shared';

const origin = 'http://cauldron.localhost:2739';
const token = 'bd66f0c1a2b3c4d5e6f708192a3b4c5d';

test('the command has everything that the bridge needs', () => {
  assert.equal(bridgeCommand(origin, { token }, false), `CAULDRON_BRIDGE_TOKEN=${token} cauldron-bridge --origin ${origin}`);
  assert.equal(bridgeCommand(origin, { token, url: 'ws://127.0.0.1:5000/' }, true), `$env:CAULDRON_BRIDGE_TOKEN='${token}'; cauldron-bridge --origin ${origin} --port 5000`);
});

test('the installed bridge runs by its quoted path with or without a token', () => {
  const bare = `cauldron-bridge --origin ${origin}`;
  assert.equal(installedBridgePath(false), '$HOME/.local/bin/cauldron-bridge');
  assert.equal(installedBridgePath(true), String.raw`$env:LOCALAPPDATA\Cauldron\bin\cauldron-bridge.exe`);
  assert.equal(installedBridgeCommand(bare, false), `"$HOME/.local/bin/cauldron-bridge" --origin ${origin}`);
  assert.equal(installedBridgeCommand(bare, true), String.raw`& "$env:LOCALAPPDATA\Cauldron\bin\cauldron-bridge.exe" --origin ${origin}`);

  const address = { token: 'test-cauldron-bridge', url: 'ws://127.0.0.1:5000/' };
  const options = ' --allow 192.168.1.10 --allow 192.168.1.11';
  const args = `--origin ${origin} --port 5000${options}`;
  assert.equal(installedBridgeCommand(bridgeCommand(origin, address, false) + options, false), `CAULDRON_BRIDGE_TOKEN=${address.token} "$HOME/.local/bin/cauldron-bridge" ${args}`);
  assert.equal(installedBridgeCommand(bridgeCommand(origin, address, true) + options, true), String.raw`$env:CAULDRON_BRIDGE_TOKEN='${address.token}'; & "$env:LOCALAPPDATA\Cauldron\bin\cauldron-bridge.exe" ${args}`);
});

test('an explicit bridge path stays intact', () => {
  const explicit = `/opt/bin/cauldron-bridge --origin ${origin}`;
  assert.equal(installedBridgeCommand(explicit, false), explicit);
});

test('a token can be pasted alone, or with everything around it', () => {
  assert.deepEqual(readBridgeAddress(` ${token}\n`), { url: undefined, token });
  const printed = ['cauldron-bridge 0.1.0', 'Listening on ws://127.0.0.1:51011/', `Allowed to connect: ${origin}`, 'Name servers: 192.168.1.1:53', `Token: ${token}`, 'refused a client: wrong token'];
  for (const separator of ['\n', '\r\n', '']) assert.deepEqual(readBridgeAddress(printed.join(separator)), { url: 'ws://127.0.0.1:51011/', token });
  for (const text of ['', 'too short', 'these are several words', origin.slice(0, 10)]) assert.equal(readBridgeAddress(text), undefined, text);
});
