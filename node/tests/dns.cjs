// Asks tests/dns-server.cjs, which this starts with the image's Node. Prints the same with every Node 24.
const dns = require('dns'), { spawn } = require('child_process');
const PORT = 5400 + (process.pid % 500);
const show = async (what, act) => { try { console.log(what, JSON.stringify(await act())); } catch (error) { console.log(what, error.name, error.code, error.syscall, error.hostname, error.message); } };
(async () => {
  const server = spawn('/usr/local/bin/node', [`${__dirname}/dns-server.cjs`, String(PORT)], { stdio: 'inherit' });
  const resolver = new dns.promises.Resolver({ timeout: 3000, tries: 2 }); resolver.setServers([`127.0.0.1:${PORT}`]);
  for (let i = 0; i < 40; i++) { try { await resolver.resolve4('a.test'); break; } catch { await new Promise((resolve) => setTimeout(resolve, 250)); } }
  for (const type of ['A', 'AAAA', 'MX', 'TXT', 'SRV', 'NS', 'CNAME', 'SOA', 'NAPTR', 'CAA']) await show(type, () => resolver.resolve('a.test', type));
  await show('ttl', () => resolver.resolve4('a.test', { ttl: true }));
  await show('long', async () => (await resolver.resolveTxt('long.test')).length);
  await show('reverse', () => resolver.reverse('10.2.3.4'));
  for (const host of ['nobody.test', 'refused.test', 'fail.test']) await show(host, () => resolver.resolve4(host));
  await show('no data', () => resolver.resolvePtr('a.test'));
  const quick = new dns.promises.Resolver({ timeout: 100, tries: 1 }); quick.setServers([`127.0.0.1:${PORT}`]);
  await show('silent', () => quick.resolve4('silent.test'));
  const waiting = show('cancelled', () => resolver.resolve4('silent.test')); resolver.cancel(); await waiting;
  await show('lookup', () => dns.promises.lookup('127.0.0.1')); await show('localhost', () => dns.promises.lookup('localhost', { family: 4 }));
  await show('nobody', () => dns.promises.lookup('nobody.invalid'));
  server.kill();
})();
