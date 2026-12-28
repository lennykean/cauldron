// A name server for tests/dns.cjs. It needs UDP, so the image's Node has to run it: node dns-server.cjs PORT
const dgram = require('dgram'), net = require('net');
const name = (text) => Buffer.concat([...text.split('.').filter(Boolean).map((part) => Buffer.from([part.length, ...Buffer.from(part)])), Buffer.from([0])]);
const u16 = (...values) => Buffer.from(values.flatMap((value) => [value >> 8, value & 255]));
const text = (value) => Buffer.from([value.length, ...Buffer.from(value)]);
const RECORDS = {
  'a.test': { 1: [Buffer.from([10, 1, 2, 3]), Buffer.from([10, 1, 2, 4])], 28: [Buffer.from('20010db8000000000000000000000001', 'hex')], 15: [Buffer.concat([u16(10), name('mail.test')]), Buffer.concat([u16(5), name('other.test')])], 16: [Buffer.concat([text('one'), text('two')]), text('three')], 33: [Buffer.concat([u16(1, 2, 8080), name('srv.test')])], 2: [name('ns.test')], 5: [name('alias.test')], 6: [Buffer.concat([name('ns.test'), name('admin.test'), u16(0, 7, 0, 100, 0, 200, 0, 300, 0, 60)])], 35: [Buffer.concat([u16(1, 2), text('s'), text('SIP+D2U'), text(''), name('sip.test')])], 257: [Buffer.concat([Buffer.from([0]), text('issue'), Buffer.from('ca.test')])], 52: [Buffer.from([3, 1, 1, 170, 187])] },
  '4.3.2.10.in-addr.arpa': { 12: [name('back.test')] },
  'long.test': { 16: Array.from({ length: 20 }, (_, i) => text(`number ${i} ${'x'.repeat(60)}`)) },
};
function answer(question, isTcp) {
  const labels = []; let at = 12;
  while (question[at]) { labels.push(question.toString('latin1', at + 1, at + 1 + question[at])); at += question[at] + 1; }
  const type = question.readUInt16BE(at + 1), host = labels.join('.').toLowerCase();
  if (host === 'silent.test') return undefined;
  const code = host === 'refused.test' ? 5 : host === 'fail.test' ? 2 : RECORDS[host] ? 0 : 3;
  const found = (RECORDS[host]?.[type] ?? []).map((data) => Buffer.concat([Buffer.from([0xc0, 12]), u16(type, 1, 0, 60, data.length), data]));
  const body = question.subarray(12, at + 5), all = Buffer.concat([question.subarray(0, 2), u16(0x8180 | code, 1, found.length, 0, 0), body, ...found]);
  return isTcp || all.length <= 512 ? all : Buffer.concat([question.subarray(0, 2), u16(0x8380, 1, 0, 0, 0), body]);
}
const port = Number(process.argv[2]), udp = dgram.createSocket('udp4');
udp.on('message', (question, from) => { const reply = answer(question, false); if (reply) udp.send(reply, from.port, from.address); });
net.createServer((socket) => socket.on('data', (data) => { const reply = answer(data.subarray(2), true); if (reply) socket.end(Buffer.concat([u16(reply.length), reply])); })).listen(port, '127.0.0.1');
udp.bind(port, '127.0.0.1');
