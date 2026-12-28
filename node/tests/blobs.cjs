// Prints the same with every Node 24: `Blob`, `File`, `FormData` and what uses them.
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const log = (...args) => console.log(...args), text = (bytes) => Buffer.from(bytes).toString();
(async () => {
  const blob = new Blob(['ab\nc', new Uint8Array([100, 101]), new Uint8Array([1, 102, 103, 1]).subarray(1, 3), new Blob(['ü€'])], { type: 'Text/PLAIN' });
  log(blob, await blob.text(), blob.size, text(await blob.arrayBuffer()), (await blob.bytes()).length);
  const parts = blob.slice(2, -3, 'x/y'); log(parts, JSON.stringify(await parts.text()), await parts.slice(-3).text(), (await blob.slice(5, 2).text()).length);
  let pieces = []; for await (const piece of blob.stream()) pieces.push(text(piece)); log(pieces.length, pieces.join('|'));
  const reader = blob.stream().getReader({ mode: 'byob' }); log(text((await reader.read(new Uint8Array(3))).value)); await reader.cancel();
  const large = new Blob([new Uint8Array(3_000_000).fill(7), 'end']); log(large.size, (await large.arrayBuffer()).byteLength, (await large.slice(2_999_998).bytes()).join());
  const copy = structuredClone(blob); log(copy instanceof Blob, await copy.text(), copy);
  const { port1, port2 } = new MessageChannel(); port1.postMessage({ blob }); await new Promise((done) => port2.once('message', async ({ blob }) => { log('port', await blob.text()); port2.close(); done(); }));
  const file = new File(['hello'], 'a.txt', { type: 'text/plain', lastModified: 5 }); log(file, await file.text());
  const url = URL.createObjectURL(file); log(url.replace(/[0-9a-f-]{36}/, 'ID'), await require('buffer').resolveObjectURL(url).text()); URL.revokeObjectURL(url); log(require('buffer').resolveObjectURL(url));
  const place = path.join(os.tmpdir(), 'blob.bin'); fs.writeFileSync(place, 'x'.repeat(70_000) + 'last');
  const opened = await fs.openAsBlob(place, { type: 'a/b' }); log(opened, (await opened.text()).length, await opened.slice(69_998).text());
  try { structuredClone(opened); } catch (error) { log(error.name, error.message); }
  fs.writeFileSync(place, 'other'); await opened.text().catch(({ name, message }) => log(name, message)); fs.unlinkSync(place);
  const form = new FormData(); form.append('name', 'wörth'); form.append('file', file); form.append('blob', new Blob(['123']), 'other.bin');
  log([...form.entries()].map(([name, value]) => `${name}=${typeof value === 'string' ? value : value.name}`).join());
  const boundary = (value) => value.replaceAll(/-+formdata-undici-\d+/g, 'BOUNDARY');
  const server = http.createServer(async (request, response) => { const body = []; for await (const part of request) body.push(part); response.setHeader('content-type', 'text/x'); response.end(JSON.stringify([boundary(String(request.headers['content-type'])), request.headers['content-length'], boundary(Buffer.concat(body).toString())])); }).listen(0, '127.0.0.1', async () => {
    const send = (body) => fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST', body, duplex: 'half' });
    log(await (await send(form)).text()); log(await (await send(blob)).text()); const answer = await (await send(file)).blob(); log(answer, await answer.text());
    log(await (await send(new Blob(['streamed']).stream())).text());
    const sent = new Response(form); const again = await sent.formData(); log(again.get('name'), await again.get('file').text(), again.get('file').type);
    server.close(); server.closeAllConnections();
  });
})();
