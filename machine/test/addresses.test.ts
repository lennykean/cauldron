// Which addresses containers may reach. The bridge has the same rules: bridge/src/policy.rs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AddressPolicy, normalizeAddress } from '../src/addresses.ts';

const what = (address: string, policy = new AddressPolicy()) => policy.check(address)?.what ?? 'allowed';

test('addresses have one usual form', () => {
  for (const [text, expected] of [
    ['1.2.3.4', '1.2.3.4'],
    ['2606:4700:0:0:0:0:0:1111', '2606:4700::1111'],
    ['2606:4700::', '2606:4700::'],
    ['::', '::'],
    ['::1', '::1'],
    ['0:0:1:0:0:0:0:1', '0:0:1::1'],
    ['2001:DB8::A', '2001:db8::a'],
    ['::ffff:1.2.3.4', '::ffff:1.2.3.4'],
    ['64:ff9b::1.2.3.4', '64:ff9b::102:304'],
    // Forms that programs read differently, and texts that are no address.
    ['01.2.3.4', null],
    ['1.2.3', null],
    ['1.2.3.256', null],
    ['1.2.3.4 ', null],
    ['1::2::3', null],
    ['1:2:3:4:5:6:7', null],
    ['1:2:3:4:5:6:7:8:9', null],
    ['::12345', null],
    ['example.com', null],
    ['', null],
  ] as const) {
    assert.equal(normalizeAddress(text), expected, text);
  }
});

test('only the public internet can be reached', () => {
  for (const address of ['1.1.1.1', '8.8.8.8', '172.15.255.255', '172.32.0.0', '100.63.255.255', '100.128.0.0', '2606:4700::1111']) {
    assert.equal(what(address), 'allowed', address);
  }
  for (const [address, reason] of [
    ['10.1.2.3', 'a private address'],
    ['172.16.0.1', 'a private address'],
    ['172.31.255.255', 'a private address'],
    ['192.168.65.254', 'a private address'],
    ['100.64.0.1', 'a shared private address'],
    ['127.0.0.1', 'a loopback address'],
    ['127.255.255.255', 'a loopback address'],
    ['169.254.169.254', 'a link-local address'],
    ['198.18.0.1', 'a reserved address'],
    ['0.0.0.0', 'not a usable address'],
    ['255.255.255.255', 'not a usable address'],
    ['239.255.255.250', 'a multicast address'],
    ['::1', 'a loopback address'],
    ['::', 'not a usable address'],
    ['fd00::1', 'a private address'],
    ['fe80::1', 'a link-local address'],
    ['ff02::1', 'a multicast address'],
    ['localhost', 'not an address'],
  ] as const) {
    assert.equal(what(address), reason, address);
  }
});

test('an IPv4 address inside an IPv6 one follows the same rules', () => {
  for (const address of ['::ffff:127.0.0.1', '::ffff:7f00:1', '::127.0.0.1', '64:ff9b::10.0.0.1', '64:ff9b:1::10.0.0.1', '2002:7f00:1::', '2001:0:1:2:3:4:80ff:fffe']) {
    assert.notEqual(what(address), 'allowed', address);
  }
  assert.equal(what('::ffff:1.1.1.1'), 'allowed');
  assert.equal(what('64:ff9b::1.1.1.1'), 'allowed');
});

test('the user can allow private addresses, but nothing that makes no sense', () => {
  const some = new AddressPolicy({ allow: ['192.168.1.0/24', '127.0.0.1', 'fd00::/8'] });
  assert.equal(what('192.168.1.77', some), 'allowed');
  assert.equal(what('192.168.2.1', some), 'a private address');
  assert.equal(what('127.0.0.1', some), 'allowed');
  assert.equal(what('127.0.0.2', some), 'a loopback address');
  assert.equal(what('::ffff:127.0.0.1', some), 'allowed');
  assert.equal(what('fd12::1', some), 'allowed');
  const all = new AddressPolicy({ allowPrivate: true });
  assert.equal(what('10.0.0.1', all), 'allowed');
  assert.equal(what('::1', all), 'allowed');
  assert.equal(what('0.0.0.0', all), 'not a usable address');
  assert.equal(what('224.0.0.1', all), 'a multicast address');
});

test('a range has to be one', () => {
  assert.throws(() => new AddressPolicy({ allow: ['192.168.1.5/24'] }), /Did you mean 192\.168\.1\.0\/24/);
  for (const range of ['192.168.1.0/33', '192.168.1/24', 'home', '1.2.3.4/', 'fd00::/129']) {
    assert.throws(() => new AddressPolicy({ allow: [range] }), Error, range);
  }
});
