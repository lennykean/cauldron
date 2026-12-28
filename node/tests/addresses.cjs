// Lists of addresses that a program refuses, and addresses with a port.
const { BlockList, SocketAddress, connect, createServer } = require('node:net');
const { MessageChannel, receiveMessageOnPort } = require('node:worker_threads');

const attempt = (act) => {
  try {
    return act();
  } catch ({ name, code, message }) {
    return `${name} ${code} ${message}`;
  }
};

const list = new BlockList();
list.addAddress('1.1.1.1');
list.addAddress('::ffff:2.2.2.2', 'ipv6');
list.addAddress(new SocketAddress({ address: '3.3.3.3', port: 5 }));
list.addAddress(new SocketAddress({ address: '3.3.3.3', port: 6 }));
list.addRange('10.0.0.1', '10.0.0.10');
list.addRange('2001:db8::1', '2001:db8::ff', 'ipv6');
list.addSubnet('8592:757c:efae:4e45::', 63, 'ipv6');
list.addSubnet('10.1.2.3', 15);
list.addSubnet('10.1.2.3', 15);
console.log(list, list.size);
const asked = ['1.1.1.1', '1.1.1.2', '2.2.2.2', '3.3.3.3', '10.0.0.0', '10.0.0.1', '10.0.0.10', '10.0.0.11', '10.1.255.255', '10.2.0.0', 'nonsense', '',
  '::ffff:1.1.1.1', '::ffff:10.0.0.5', '::ffff:10.0.77.5', '::1.1.1.1', '2001:db8::', '2001:DB8:0::ff', '2001:db8::100', '8592:757c:efae:4e45:9::', '8592:757c:efae:4e46::'];
for (const address of asked) console.log(address, list.check(address), list.check(address, 'ipv6'));

list.removeAddress('1.1.1.1');
list.removeAddress('9.9.9.9');
list.removeRange('10.0.0.1', '10.0.0.10');
list.removeSubnet('10.1.2.3', 15);
console.log(list.rules, list.check('1.1.1.1'), list.check('10.1.0.0'));
console.log(attempt(() => list.addRange('5.5.5.5', '1.1.1.1')), attempt(() => list.addSubnet('1.1.1.1', 33)), attempt(() => list.addAddress('1.2.3')));

// Networks that are larger than one kind of address.
for (const [network, prefix, family] of [['::', 0, 'ipv6'], ['0.0.0.0', 0, 'ipv4'], ['::ffff:10.0.0.0', 104, 'ipv6']]) {
  const one = new BlockList();
  one.addSubnet(network, prefix, family);
  console.log(network, prefix, ['10.2.3.4', '11.2.3.4'].map((address) => one.check(address)), ['::1', '::ffff:10.1.1.1', '::ffff:11.1.1.1'].map((address) => one.check(address, 'ipv6')));
}
const wide = new BlockList();
wide.addRange('::1', 'ff::', 'ipv6');
console.log(wide.check('1.2.3.4'), wide.check('::ffff:1.2.3.4', 'ipv6'), wide.check('::', 'ipv6'));

for (const family of ['ipv4', 'ipv6']) {
  for (const address of ['1.2.3.4', '01.2.3.4', '1.2.3.4 ', '::FFFF:1.2.3.4', '2001:DB8::0:1', '::1.2.3.4', '1:0:0:2:0:0:0:3', '1:2:3:4:5:6:0:8', 'fe80::1%eth0', 'ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255', 'ffff:ffff:ffff:ffff:ffff:ffff:255.255.255.255%eth0', '::', '::2', '::1:2', '::g', '1::2::3']) {
    console.log(family, address, attempt(() => new SocketAddress({ address, family, port: 7, flowlabel: 9 })));
  }
}
console.log(new SocketAddress(), SocketAddress.parse('1.2.3.4:80'), SocketAddress.parse('[::1]:80'), SocketAddress.parse('nobody'));

// A copy has the rules that come later, too.
const { port1, port2 } = new MessageChannel();
port1.postMessage({ list, address: new SocketAddress({ port: 5 }) });
const copy = receiveMessageOnPort(port2).message;
list.addAddress('7.7.7.7');
console.log(BlockList.isBlockList(copy.list), copy.list.check('7.7.7.7'), copy.address, structuredClone(list).check('7.7.7.7'));
port1.close();

// All other ways to change a list. Node itself has no order for more than a few addresses.
const changed = new BlockList();
changed.addAddresses(['8.8.8.8', new SocketAddress({ address: '9.9.9.9' })]);
changed.addAddresses(['::8', '::9'], 'ipv6');
changed.addAddress('8.8.8.8');
changed.addCIDR('10.0.0.0/8');
changed.addCIDRs(BlockList.PRIVATE_RANGES);
changed.addRange(new SocketAddress({ address: '4.4.4.4' }), new SocketAddress({ address: '5.5.5.5' }));
changed.addSubnet(new SocketAddress({ address: '6.6.6.6' }), 31);
console.log(changed.size, changed.rules.toSorted(), JSON.stringify(changed) === JSON.stringify(changed.rules));
console.log(['8.8.8.8', '9.9.9.9', '172.31.0.1', '172.32.0.1', '4.255.0.1', '5.5.5.6', '6.6.6.7', '6.6.6.8'].map((address) => changed.check(address)));
console.log(changed.check(new SocketAddress({ address: '::9', family: 'ipv6' })), changed.check('fe81::', 'IPv6'), changed.check('9.9.9.9', 'IPv4'));
changed.removeCIDR('172.16.0.0/12');
changed.removeCIDR('10.0.0.0/8');
changed.removeAddress('::ffff:8.8.8.8', 'ipv6');
changed.removeRange(new SocketAddress({ address: '4.4.4.4' }), new SocketAddress({ address: '5.5.5.5' }));
console.log(changed.rules.toSorted(), changed.check('10.1.1.1'));
for (const wrong of ['10.0.0.0', '10.0.0.0/33', '10.0.0.0/x', 'x/8', '::/129']) console.log(attempt(() => changed.addCIDR(wrong)));
for (const wrong of [() => changed.addAddresses('8.8.8.8'), () => changed.addAddress(1), () => changed.check(), () => changed.fromJSON('{}'), () => changed.fromJSON([1])]) console.log(attempt(wrong));
changed.clear();
console.log(changed.size, changed.rules, changed.check('8.8.8.8'), BlockList.isBlockList({}), SocketAddress.isSocketAddress(new SocketAddress()));

const other = new BlockList();
other.fromJSON(JSON.stringify(list));
console.log(other.rules.length === list.rules.length);

// What it is for.
const refused = new BlockList();
refused.addAddress('127.0.0.1');
const server = createServer({ blockList: refused }, () => console.log('nobody comes')).listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  connect({ port, host: '127.0.0.1', blockList: refused }).on('error', ({ code }) => {
    console.log(code);
    connect(port, '127.0.0.1').on('error', () => {}).on('close', () => {
      console.log('refused');
      server.close();
    }).resume();
  });
});
