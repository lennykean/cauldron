// Prints the same with every Node 24: ciphers, passwords, key exchange and primes, also with wrong data.
const crypto = require('crypto');
const log = (...args) => console.log(...args), hex = (bytes) => Buffer.from(bytes).toString('hex');
/** What happens, or the error with everything that Node says about it. */
const show = (name, act) => { let result; try { result = act(); if (result instanceof Uint8Array || result instanceof ArrayBuffer) result = hex(result); } catch (error) { result = [error.constructor.name, error.code, error.message, error.library, error.reason, error.opensslErrorStack]; } log(name, result); };
const later = (name, act) => new Promise((done) => { try { act((error, value) => { log(name, error ? [error.constructor.name, error.code, error.message] : value instanceof Uint8Array || value instanceof ArrayBuffer ? hex(value) : value); done(); }); } catch (error) { log(name, 'thrown', error.code, error.message); done(); } });
const bytes = (size, from = 0) => Buffer.from(Array.from({ length: size }, (_, index) => (index * 7 + from) & 255));
const plain = Buffer.from('The witch puts everything into one cauldron.');

for (const name of ['aes-128-cbc', 'aes-192-ctr', 'aes-256-ecb', 'aes-256-cfb8', 'AES256', 'aes-128-ofb', 'aria-128-cbc', 'camellia-256-cbc', 'des-ede3-cbc', 'chacha20', 'aes-128-cbc-cts', 'aes-256-xts', 'id-aes128-wrap', 'aes-256-wrap', 'sm4-cbc']) {
  const info = crypto.getCipherInfo(name); log(name, info);
  if (!info) continue;
  const key = bytes(info.keyLength, 1), iv = info.ivLength ? bytes(info.ivLength, 9) : null, text = /wrap/.test(name) ? plain.subarray(0, 32) : plain;
  show(`${name} there`, () => { const cipher = crypto.createCipheriv(name, key, iv); const all = Buffer.concat([cipher.update(text), cipher.final()]); const back = crypto.createDecipheriv(name, key, iv); return [hex(all), Buffer.concat([back.update(all), back.final()]).equals(text)]; });
}
for (const [name, options] of [['aes-128-gcm'], ['aes-256-gcm', { authTagLength: 12 }], ['aes-192-ccm', { authTagLength: 16 }], ['aes-256-ocb', { authTagLength: 16 }], ['chacha20-poly1305'], ['chacha20-poly1305', { authTagLength: 16 }], ['aes-128-siv']]) {
  const info = crypto.getCipherInfo(name); log(name, info); if (!info) continue;
  const key = bytes(info.keyLength, 3), iv = info.mode === 'siv' ? null : bytes(12, 5), size = { plaintextLength: plain.length }, extra = Buffer.from('for the witch');
  let sealed, tag;
  show(`${name} seal`, () => { const cipher = crypto.createCipheriv(name, key, iv, options); cipher.setAAD(extra, size); sealed = Buffer.concat([cipher.update(plain), cipher.final()]); tag = cipher.getAuthTag(); return [hex(sealed), hex(tag)]; });
  if (!sealed) continue;
  const open = (data, proof, about = extra, secret = key) => { const cipher = crypto.createDecipheriv(name, secret, iv, options); cipher.setAAD(about, size); if (proof) cipher.setAuthTag(proof); return Buffer.concat([cipher.update(data), cipher.final()]).toString(); };
  const changed = (from) => { const copy = Buffer.from(from); copy[3] ^= 1; return copy; };
  show(`${name} open`, () => open(sealed, tag));
  show(`${name} other data`, () => open(changed(sealed), tag));
  show(`${name} other tag`, () => open(sealed, changed(tag)));
  show(`${name} short tag`, () => open(sealed, tag.subarray(0, 5)));
  show(`${name} no tag`, () => open(sealed));
  show(`${name} other extra`, () => open(sealed, tag, changed(extra)));
  show(`${name} other key`, () => open(sealed, tag, extra, changed(key)));
}
show('gcm without data', () => { const cipher = crypto.createCipheriv('aes-128-gcm', bytes(16), bytes(12)); return [hex(cipher.update('')), hex(cipher.final()), hex(cipher.getAuthTag())]; });
show('gcm long start', () => { const cipher = crypto.createCipheriv('aes-128-gcm', bytes(16), bytes(64)); return [cipher.update('abc', 'utf8', 'base64'), cipher.final('base64'), cipher.getAuthTag().toString('base64')]; });
show('gcm tag too early', () => crypto.createCipheriv('aes-128-gcm', bytes(16), bytes(12)).getAuthTag());
show('gcm tag of 5', () => crypto.createCipheriv('aes-128-gcm', bytes(16), bytes(12), { authTagLength: 5 }));
show('ccm without tag size', () => crypto.createCipheriv('aes-128-ccm', bytes(16), bytes(12)));
show('ccm extra without size', () => crypto.createCipheriv('aes-128-ccm', bytes(16), bytes(12), { authTagLength: 16 }).setAAD(bytes(3)));
show('ccm too long', () => crypto.createCipheriv('aes-128-ccm', bytes(16), bytes(13), { authTagLength: 16 }).update(Buffer.alloc(65_536)));
show('ccm twice', () => { const cipher = crypto.createDecipheriv('aes-128-ccm', bytes(16), bytes(12), { authTagLength: 16 }); cipher.setAuthTag(bytes(16)); return [cipher.update('abc').length, cipher.update('abc')]; });
show('chacha long start', () => crypto.createCipheriv('chacha20-poly1305', bytes(32), bytes(13)));
show('unknown', () => crypto.createCipheriv('nonsense', bytes(16), null));
show('tls only', () => crypto.createCipheriv('aes-128-cbc-hmac-sha1', bytes(16), bytes(16)));
show('no start', () => crypto.createCipheriv('aes-128-cbc', bytes(16), null));
show('wrong start', () => crypto.createCipheriv('aes-128-cbc', bytes(16), bytes(15)));
show('wrong key', () => crypto.createCipheriv('aes-128-cbc', bytes(15), bytes(16)));
show('same halves', () => crypto.createCipheriv('aes-128-xts', Buffer.alloc(32), bytes(16)));
show('wrong end', () => { const cipher = crypto.createDecipheriv('aes-128-cbc', bytes(16), bytes(16)); cipher.update(bytes(32)); return cipher.final(); });
show('no full block', () => { const cipher = crypto.createDecipheriv('aes-128-cbc', bytes(16), bytes(16)); cipher.update(bytes(31)); return cipher.final(); });
show('without padding', () => { const cipher = crypto.createCipheriv('aes-128-cbc', bytes(16), bytes(16)); cipher.setAutoPadding(false); return [hex(cipher.update(bytes(16))), hex(cipher.final())]; });
show('without padding, short', () => { const cipher = crypto.createCipheriv('aes-128-cbc', bytes(16), bytes(16)); cipher.setAutoPadding(false); cipher.update(bytes(15)); return cipher.final(); });
show('after the end', () => { const cipher = crypto.createCipheriv('aes-128-cbc', bytes(16), bytes(16)); cipher.final(); return cipher.final(); });
show('data after the end', () => { const cipher = crypto.createCipheriv('aes-128-cbc', bytes(16), bytes(16)); cipher.final(); return cipher.update('x'); });
show('in pieces', () => { const cipher = crypto.createCipheriv('aes-256-cbc', crypto.createSecretKey(bytes(32)), bytes(16)); let all = ''; for (let at = 0; at < 100; at += 7) all += cipher.update(bytes(7, at), undefined, 'hex'); return all + cipher.final('hex'); });

for (const name of ['sha3-256', 'ripemd160', 'blake2b512', 'shake128', 'shake256', 'sm3', 'RSA-SHA256', 'sha512-256', 'md5-sha1']) {
  show(name, () => { const hash = crypto.createHash(name).update('abc'); return [hash.copy().update('d').digest('hex'), hash.digest('hex'), crypto.createHmac(name.startsWith('shake') ? 'sha1' : name, 'key').update('abc').digest('hex')]; });
}
show('shake of 5', () => crypto.createHash('shake256', { outputLength: 5 }).update('abc').digest('hex') + crypto.hash('sha3-512', 'abc', 'base64'));
show('sha256 of 5', () => crypto.createHash('sha256', { outputLength: 5 })); show('no hash', () => crypto.createHash('nonsense')); show('no hmac', () => crypto.createHmac('nonsense', 'x'));
show('safe', () => [crypto.timingSafeEqual(bytes(5), bytes(5)), crypto.timingSafeEqual(bytes(5), bytes(5, 1))]); show('safe sizes', () => crypto.timingSafeEqual(bytes(5), bytes(4)));

show('pbkdf2', () => crypto.pbkdf2Sync('secret', 'salt', 1000, 40, 'sha512')); show('pbkdf2 sha3', () => crypto.pbkdf2Sync('', '', 1, 10, 'sha3-256')); show('pbkdf2 none', () => crypto.pbkdf2Sync('secret', 'salt', 1, 10, 'nonsense'));
show('hkdf', () => crypto.hkdfSync('sha256', 'key', 'salt', 'info', 42)); show('hkdf empty', () => crypto.hkdfSync('sha1', '', '', '', 0)); show('hkdf no salt', () => crypto.hkdfSync('sha384', crypto.createSecretKey(bytes(9)), '', '', 60)); show('hkdf long', () => crypto.hkdfSync('sha256', 'key', 'salt', 'info', 255 * 32 + 1)); show('hkdf none', () => crypto.hkdfSync('nonsense', 'key', 'salt', 'info', 3));
show('scrypt', () => crypto.scryptSync('secret', 'salt', 32, { N: 1024 })); show('scrypt none', () => crypto.scryptSync('secret', 'salt', 0)); show('scrypt N', () => crypto.scryptSync('secret', 'salt', 32, { N: 1000 })); show('scrypt memory', () => crypto.scryptSync('secret', 'salt', 32, { N: 2 ** 20 }));

for (const name of ['prime256v1', 'secp256k1', 'secp521r1', 'secp224r1', 'brainpoolP256r1']) show(name, () => {
  const [one, two] = [crypto.createECDH(name), crypto.createECDH(name)]; one.setPrivateKey(bytes(20, 1)); two.setPrivateKey(bytes(20, 2));
  const secret = one.computeSecret(two.getPublicKey(null, 'compressed'));
  return [one.getPublicKey('hex', 'compressed'), hex(one.getPublicKey(null, 'hybrid')).slice(0, 10), hex(secret), secret.equals(two.computeSecret(one.getPublicKey())), one.getPrivateKey('hex'), crypto.ECDH.convertKey(one.getPublicKey(), name, null, 'hex', 'compressed') === one.getPublicKey('hex', 'compressed')];
});
const ecdh = crypto.createECDH('prime256v1'); show('no keys', () => ecdh.getPublicKey()); show('no own key', () => ecdh.computeSecret(bytes(65))); show('zero key', () => ecdh.setPrivateKey(Buffer.alloc(32))); show('too large', () => ecdh.setPrivateKey(Buffer.alloc(32, 255)));
log(ecdh.generateKeys().length, ecdh.getPrivateKey().length > 28); show('off the curve', () => ecdh.computeSecret(Buffer.concat([Buffer.from([4]), bytes(64)]))); show('infinity', () => ecdh.computeSecret(Buffer.from([0]))); show('curve', () => crypto.createECDH('P-256')); show('no curve', () => crypto.createECDH('nonsense')); show('convert', () => crypto.ECDH.convertKey(bytes(33), 'prime256v1')); log(crypto.getCurves().length);

const [alice, bob] = [crypto.getDiffieHellman('modp14'), crypto.createDiffieHellman(crypto.getDiffieHellman('modp14').getPrime(), 2)]; alice.generateKeys(); bob.setPrivateKey(bytes(30, 1)); bob.generateKeys();
log(alice.computeSecret(bob.getPublicKey()).equals(bob.computeSecret(alice.getPublicKey())), bob.getPublicKey('hex').slice(0, 40), alice.verifyError, bob.verifyError, bob.getGenerator('hex'), bob.getPrivateKey('hex'));
for (const key of [Buffer.alloc(1), Buffer.from([1]), alice.getPrime()]) show('bad peer', () => alice.computeSecret(key));
show('no group', () => crypto.getDiffieHellman('modp99')); show('dh small', () => crypto.createDiffieHellman(1)); show('dh generator', () => crypto.createDiffieHellman(bob.getPrime(), Buffer.from([1]))); show('dh large generator', () => crypto.createDiffieHellman(bob.getPrime(), bob.getPrime())); show('dh no key', () => crypto.createDiffieHellman(bob.getPrime()).getPublicKey());
show('dh tiny', () => crypto.createDiffieHellman(Buffer.from([15])).verifyError); show('dh short', () => crypto.createDiffieHellman(64)); show('dh new', () => crypto.createDiffieHellman(256, 5).getPrime().length);
const mersenne = 2n ** 521n - 1n, number = (value) => Buffer.from(value.toString(16).padStart(140, '0'), 'hex'); show('dh numbers', () => [mersenne, mersenne - 2n, mersenne - 1n].map((prime) => [2, 5].map((generator) => crypto.createDiffieHellman(number(prime), generator).verifyError)));
show('dh both', () => { const [one, two] = [1, 2].map((from) => { const side = crypto.createDiffieHellman(number(mersenne), 3); side.setPrivateKey(bytes(20, from)); side.generateKeys(); return side; }); return [one.computeSecret(two.getPublicKey(), null, 'hex'), one.computeSecret(two.getPublicKey()).equals(two.computeSecret(one.getPublicKey()))]; });

log(crypto.checkPrimeSync(97n), crypto.checkPrimeSync(Buffer.from([91])), crypto.checkPrimeSync(2n ** 127n - 1n, { checks: 10 }), crypto.generatePrimeSync(64).byteLength, crypto.checkPrimeSync(crypto.generatePrimeSync(61, { bigint: true })), crypto.generatePrimeSync(32, { add: 12n, rem: 11n, bigint: true }) % 12n, crypto.checkPrimeSync((crypto.generatePrimeSync(48, { safe: true, bigint: true }) - 1n) / 2n));
show('prime add', () => crypto.generatePrimeSync(4, { add: 100n })); show('prime rem', () => crypto.generatePrimeSync(32, { add: 11n, rem: 12n }));
(async () => {
  await later('pbkdf2', (done) => crypto.pbkdf2('secret', 'salt', 10, 20, 'sha1', done)); await later('scrypt', (done) => crypto.scrypt('secret', 'salt', 20, { N: 16 }, done)); await later('hkdf', (done) => crypto.hkdf('sha512', 'key', 'salt', 'info', 20, done));
  await later('scrypt bad', (done) => crypto.scrypt('secret', 'salt', 20, { N: 5 }, done)); await later('prime', (done) => crypto.checkPrime(101n, done)); await later('size', (done) => crypto.generatePrime(32, (error, prime) => done(error, prime.byteLength)));
  const stream = crypto.createCipheriv('aes-128-cbc', bytes(16), bytes(16)); stream.end('through a stream'); const all = []; for await (const part of stream) all.push(part); log(hex(Buffer.concat(all)));
  // Node keeps an error of these for whatever comes next.
  log(crypto.getCipherInfo('aes-128-gcm', { ivLength: 20 }), crypto.getCipherInfo('aes-128-cbc', { ivLength: 20 }), crypto.getCipherInfo('aes-128-ccm', { ivLength: 14 }), crypto.getCipherInfo('aes-128-cbc', { keyLength: 20 }), crypto.getCipherInfo(1018), crypto.getCipherInfo('nonsense'), crypto.getCipherInfo('aes-256-ocb', { ivLength: 15 }));
})();
