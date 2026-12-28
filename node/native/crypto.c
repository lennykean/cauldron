// Signatures, ciphers, secrets of two keys, and secrets from passwords, for src/bindings: crypto_sig.cc,
// crypto_cipher.cc, crypto_dh.cc, crypto_hkdf.cc, crypto_pbkdf2.cc, crypto_scrypt.cc and crypto_random.cc.
#include <limits.h>
#include <openssl/core_names.h>
#include <openssl/dh.h>
#include <openssl/ec.h>
#include <openssl/err.h>
#include <openssl/hmac.h>
#include <openssl/kdf.h>
#include <openssl/rsa.h>
#include <openssl/x509.h>
#include "parts.h"

/** What JavaScript gives for a number that nobody has chosen. */
#define NONE INT_MIN

/** The size of what a hash function returns, which is zero if everybody can choose it, or minus one if there is no such function. */
int digest_size(const char *name) {
  const EVP_MD *md = EVP_get_digestbyname(name);
  return md && md != EVP_md_null() ? EVP_MD_get_size(md) : -1;
}

int digest_block(const char *name) { return EVP_MD_get_block_size(EVP_get_digestbyname(name)); }

/** Starts to compute a hash, or goes on with a copy of another one. */
EVP_MD_CTX *digest_new(const char *name, const EVP_MD_CTX *other) {
  EVP_MD_CTX *context = EVP_MD_CTX_new();
  if (context && (other ? EVP_MD_CTX_copy_ex(context, other) : EVP_DigestInit_ex(context, EVP_get_digestbyname(name), NULL)) == 1) return context;
  EVP_MD_CTX_free(context);
  return NULL;
}

/** The hash. Only some functions can give one of another size than their own. */
BIO *digest_end(EVP_MD_CTX *context, int size) {
  unsigned char *bytes = OPENSSL_malloc(size + 1);
  int is_ok = bytes && (size == EVP_MD_CTX_get_size(context) && !(EVP_MD_get_flags(EVP_MD_CTX_get0_md(context)) & EVP_MD_FLAG_XOF)
    ? EVP_DigestFinal_ex(context, bytes, NULL) : EVP_DigestFinalXOF(context, bytes, size)) == 1;
  return give(bytes, size, is_ok);
}

static int is_rsa(EVP_PKEY *key) { return EVP_PKEY_is_a(key, "RSA") || EVP_PKEY_is_a(key, "RSA-PSS"); }

// --- Signatures -------------------------------------------------------------------------------------------------------

/** RSA knows several ways to fill up a hash. Other keys have none, and what is chosen for them does not count. */
static int choose_padding(EVP_PKEY *key, EVP_PKEY_CTX *context, int padding, int salt) {
  if (!is_rsa(key)) return 1;
  if (padding == NONE) padding = EVP_PKEY_is_a(key, "RSA-PSS") ? RSA_PKCS1_PSS_PADDING : RSA_PKCS1_PADDING;
  return EVP_PKEY_CTX_set_rsa_padding(context, padding) > 0
    && (padding != RSA_PKCS1_PSS_PADDING || salt == NONE || EVP_PKEY_CTX_set_rsa_pss_saltlen(context, salt) > 0);
}

/** How far the last call has come: 0 if it did not start, 1 if it did not take the options, or 2. */
static int step;
int sign_step(void) { return step; }

static EVP_MD_CTX *start_signature(EVP_PKEY *key, const char *digest, int is_signing, int padding, int salt, const void *extra, int extra_size) {
  EVP_MD_CTX *context = EVP_MD_CTX_new();
  EVP_PKEY_CTX *options = NULL;
  OSSL_PARAM params[] = { OSSL_PARAM_construct_octet_string(OSSL_SIGNATURE_PARAM_CONTEXT_STRING, (void *)extra, extra_size), OSSL_PARAM_END };
  step = 0;
  // Only OpenSSL's own name for it works everywhere, and not the many others.
  if (digest) digest = EVP_MD_get0_name(EVP_get_digestbyname(digest));
  if ((is_signing ? EVP_DigestSignInit_ex : EVP_DigestVerifyInit_ex)(context, &options, digest, NULL, NULL, key, extra_size ? params : NULL) == 1) {
    step = 1;
    if (choose_padding(key, options, padding, salt)) {
      step = 2;
      return context;
    }
  }
  EVP_MD_CTX_free(context);
  return NULL;
}

/** `digest` is nothing for keys that have one of their own. */
BIO *sign(EVP_PKEY *key, const char *digest, const void *data, int size, int padding, int salt, const void *extra, int extra_size) {
  EVP_MD_CTX *context = start_signature(key, digest, 1, padding, salt, extra, extra_size);
  if (!context) return NULL;
  size_t length = 0;
  unsigned char *bytes = EVP_DigestSign(context, NULL, &length, data, size) == 1 ? OPENSSL_malloc(length) : NULL;
  int is_ok = bytes && EVP_DigestSign(context, bytes, &length, data, size) == 1;
  EVP_MD_CTX_free(context);
  return give(bytes, length, is_ok);
}

/** Returns 1 for a good signature, 0 for a bad one, less if it could not be checked, and NONE if it did not start. */
int verify(EVP_PKEY *key, const char *digest, const void *data, int size, const void *signature, int signature_size, int padding, int salt, const void *extra, int extra_size) {
  EVP_MD_CTX *context = start_signature(key, digest, 0, padding, salt, extra, extra_size);
  if (!context) return NONE;
  int result = EVP_DigestVerify(context, signature, signature_size, data, size);
  EVP_MD_CTX_free(context);
  return result;
}

static EVP_PKEY_CTX *start_hashed(EVP_PKEY *key, const char *digest, int is_signing, int padding, int salt) {
  EVP_PKEY_CTX *context = EVP_PKEY_CTX_new_from_pkey(NULL, key, NULL);
  step = 0;
  if (context && (is_signing ? EVP_PKEY_sign_init : EVP_PKEY_verify_init)(context) > 0) {
    step = 1;
    if (choose_padding(key, context, padding, salt) && EVP_PKEY_CTX_set_signature_md(context, EVP_get_digestbyname(digest)) == 1) return context;
  }
  EVP_PKEY_CTX_free(context);
  return NULL;
}

/** The same for data of which only the hash is there. */
BIO *sign_hash(EVP_PKEY *key, const char *digest, const void *hash, int size, int padding, int salt) {
  EVP_PKEY_CTX *context = start_hashed(key, digest, 1, padding, salt);
  if (!context) return NULL;
  size_t length = EVP_PKEY_get_size(key);
  unsigned char *bytes = OPENSSL_malloc(length);
  int is_ok = bytes && EVP_PKEY_sign(context, bytes, &length, hash, size) == 1;
  EVP_PKEY_CTX_free(context);
  return give(bytes, length, is_ok);
}

int verify_hash(EVP_PKEY *key, const char *digest, const void *hash, int size, const void *signature, int signature_size, int padding, int salt) {
  EVP_PKEY_CTX *context = start_hashed(key, digest, 0, padding, salt);
  int is_good = context && EVP_PKEY_verify(context, signature, signature_size, hash, size) == 1;
  EVP_PKEY_CTX_free(context);
  return is_good;
}

/** Whether a kind of key takes a context: some bytes that say what a signature is for. */
int sign_takes_context(EVP_PKEY *key) {
  ERR_set_mark();
  EVP_SIGNATURE *signature = EVP_SIGNATURE_fetch(NULL, EVP_PKEY_get0_type_name(key), NULL);
  const OSSL_PARAM *params = signature ? EVP_SIGNATURE_settable_ctx_params(signature) : NULL;
  int is_known = params && OSSL_PARAM_locate_const(params, OSSL_SIGNATURE_PARAM_CONTEXT_STRING)
    && (!EVP_PKEY_is_a(key, "ED25519") || OSSL_PARAM_locate_const(params, OSSL_SIGNATURE_PARAM_INSTANCE));
  EVP_SIGNATURE_free(signature);
  ERR_pop_to_mark();
  return is_known;
}

/** How long each of the two numbers of a signature is, or zero for a key whose signature is no pair of numbers. */
int sign_half(EVP_PKEY *key) {
  if (EVP_PKEY_is_a(key, "EC")) return (EVP_PKEY_get_bits(key) + 7) / 8;
  BIGNUM *q = NULL;
  if (!EVP_PKEY_is_a(key, "DSA") || !EVP_PKEY_get_bn_param(key, OSSL_PKEY_PARAM_FFC_Q, &q)) return 0;
  int size = BN_num_bytes(q);
  BN_free(q);
  return size;
}

/** From the form of OpenSSL to two numbers of `half` bytes. */
BIO *sign_split(const unsigned char *signature, int size, int half) {
  ECDSA_SIG *pair = d2i_ECDSA_SIG(NULL, &signature, size);
  unsigned char *bytes = pair ? OPENSSL_malloc(2 * half) : NULL;
  int is_ok = bytes && BN_bn2binpad(ECDSA_SIG_get0_r(pair), bytes, half) == half && BN_bn2binpad(ECDSA_SIG_get0_s(pair), bytes + half, half) == half;
  ECDSA_SIG_free(pair);
  return give(bytes, 2 * half, is_ok);
}

/** And back. */
BIO *sign_join(const unsigned char *pair, int size) {
  int half = size / 2;
  ECDSA_SIG *signature = ECDSA_SIG_new();
  ECDSA_SIG_set0(signature, BN_bin2bn(pair, half, NULL), BN_bin2bn(pair + half, half, NULL));
  unsigned char *bytes = NULL;
  int length = i2d_ECDSA_SIG(signature, &bytes);
  ECDSA_SIG_free(signature);
  return give(bytes, length, length > 0);
}

// --- Ciphers ------------------------------------------------------------------------------------------------------------

/** Ciphers that only TLS can use, because they also check what is around the data. */
static int is_for_all(const EVP_CIPHER *cipher) {
  return !(EVP_CIPHER_get_flags(cipher) & (EVP_CIPH_FLAG_CIPHER_WITH_MAC | EVP_CIPH_FLAG_TLS1_1_MULTIBLOCK));
}

/** The caller keeps what it gets: some are made for this call, and nobody frees them. */
const EVP_CIPHER *cipher_find(const char *name, int number) {
  const EVP_CIPHER *cipher = name ? EVP_get_cipherbyname(name) : EVP_get_cipherbynid(number);
  if (!cipher) {
    if (!name) name = OBJ_nid2sn(number);
    ERR_set_mark();
    cipher = name ? EVP_CIPHER_fetch(NULL, name, NULL) : NULL;
    ERR_pop_to_mark();
  }
  return cipher && cipher != EVP_enc_null() && !EVP_CIPHER_is_a(cipher, "NULL") && is_for_all(cipher) ? cipher : NULL;
}

/** For writing a key, where OpenSSL has rules of its own. */
const EVP_CIPHER *cipher_for_key(const char *name) {
  ERR_set_mark();
  const EVP_CIPHER *cipher = EVP_CIPHER_fetch(NULL, name, NULL);
  ERR_pop_to_mark();
  return cipher ? cipher : EVP_get_cipherbyname(name);
}

const char *cipher_name(const EVP_CIPHER *cipher) {
  int number = EVP_CIPHER_get_nid(cipher);
  const char *name = number ? OBJ_nid2sn(number) : NULL;
  return name ? name : EVP_CIPHER_get0_name(cipher);
}

int cipher_is_cts(const EVP_CIPHER *cipher) { return (EVP_CIPHER_get_flags(cipher) & EVP_CIPH_FLAG_CTS) != 0; }

/** Sets an option of a cipher, if it has it. */
int cipher_set(EVP_CIPHER_CTX *context, const char *name, char *value) {
  const OSSL_PARAM *known = EVP_CIPHER_CTX_settable_params(context);
  const OSSL_PARAM *option = known ? OSSL_PARAM_locate_const(known, name) : NULL;
  if (!option || option->data_type != OSSL_PARAM_UTF8_STRING) return 0;
  OSSL_PARAM params[] = { OSSL_PARAM_construct_utf8_string(name, value, 0), OSSL_PARAM_END };
  return EVP_CIPHER_CTX_set_params(context, params) == 1;
}

/** Encrypts or decrypts with a key of RSA. `way` is one of `RSA_WAYS` in ciphers.ts. */
BIO *rsa_use(EVP_PKEY *key, int way, const void *data, int size, int padding, const char *digest, const char *mask, const void *label, int label_size) {
  static int (*const starts[])(EVP_PKEY_CTX *) = { EVP_PKEY_encrypt_init, EVP_PKEY_decrypt_init, EVP_PKEY_sign_init, EVP_PKEY_verify_recover_init };
  static int (*const uses[])(EVP_PKEY_CTX *, unsigned char *, size_t *, const unsigned char *, size_t) = { EVP_PKEY_encrypt, EVP_PKEY_decrypt, EVP_PKEY_sign, EVP_PKEY_verify_recover };
  EVP_PKEY_CTX *context = EVP_PKEY_CTX_new_from_pkey(NULL, key, NULL);
  int is_ok = context && starts[way](context) > 0 && EVP_PKEY_CTX_set_rsa_padding(context, padding) > 0
    // Whoever sends broken data must not learn from the answer in which way it was broken.
    && (way != 1 || padding != RSA_PKCS1_PADDING || EVP_PKEY_CTX_ctrl_str(context, "rsa_pkcs1_implicit_rejection", "1") > 0)
    && (!digest || EVP_PKEY_CTX_set_rsa_oaep_md(context, EVP_get_digestbyname(digest)) > 0)
    && (!mask || EVP_PKEY_CTX_set_rsa_mgf1_md(context, EVP_get_digestbyname(mask)) > 0);
  if (is_ok && label_size) {
    // It belongs to the context afterwards.
    void *copy = OPENSSL_memdup(label, label_size);
    is_ok = EVP_PKEY_CTX_set0_rsa_oaep_label(context, copy, label_size) > 0;
    if (!is_ok) OPENSSL_free(copy);
  }
  size_t length = 0;
  unsigned char *bytes = is_ok && uses[way](context, NULL, &length, data, size) > 0 ? OPENSSL_malloc(length + 1) : NULL;
  is_ok = bytes && uses[way](context, bytes, &length, data, size) > 0;
  EVP_PKEY_CTX_free(context);
  return give(bytes, length, is_ok);
}

// --- Secrets of two keys --------------------------------------------------------------------------------------------

BIO *derive(EVP_PKEY *own, EVP_PKEY *other) {
  EVP_PKEY_CTX *context = EVP_PKEY_CTX_new_from_pkey(NULL, own, NULL);
  size_t most = 0;
  int is_ok = context && EVP_PKEY_derive_init(context) > 0 && EVP_PKEY_derive_set_peer(context, other) > 0
    && EVP_PKEY_derive(context, NULL, &most) > 0 && most;
  unsigned char *bytes = is_ok ? OPENSSL_zalloc(most) : NULL;
  size_t size = most;
  is_ok = bytes && EVP_PKEY_derive(context, bytes, &size) > 0;
  if (is_ok && size < most) {
    memmove(bytes + most - size, bytes, size);
    memset(bytes, 0, most - size);
  }
  EVP_PKEY_CTX_free(context);
  return give(bytes, most, is_ok);
}

/** The prime of a group with a name in the standards. All of them have the generator 2. */
static BIGNUM *group_prime(const char *name) {
  static const struct { const char *name; BIGNUM *(*get)(BIGNUM *); } groups[] = {
    { "modp1", BN_get_rfc2409_prime_768 }, { "modp2", BN_get_rfc2409_prime_1024 }, { "modp5", BN_get_rfc3526_prime_1536 },
    { "modp14", BN_get_rfc3526_prime_2048 }, { "modp15", BN_get_rfc3526_prime_3072 }, { "modp16", BN_get_rfc3526_prime_4096 },
    { "modp17", BN_get_rfc3526_prime_6144 }, { "modp18", BN_get_rfc3526_prime_8192 },
  };
  for (int index = 0; index < 8; index++) if (!strcmp(name, groups[index].name)) return groups[index].get(NULL);
  return NULL;
}

static BIO *write_number(const BIGNUM *number, int size) {
  if (!number) return NULL;
  if (size < BN_num_bytes(number)) size = BN_num_bytes(number);
  unsigned char *bytes = OPENSSL_malloc(size + 1);
  return give(bytes, size, bytes && BN_bn2binpad(number, bytes, size) == size);
}

BIO *dh_group(const char *name) {
  BIGNUM *prime = group_prime(name);
  BIO *out = write_number(prime, 0);
  BN_free(prime);
  return out;
}

/** The two numbers that both sides share. OpenSSL finds out whether they are of a known group. */
static DH *dh_new(const unsigned char *prime, int size, const unsigned char *generator, int generator_size) {
  DH *dh = DH_new();
  if (dh && DH_set0_pqg(dh, BN_bin2bn(prime, size, NULL), NULL, BN_bin2bn(generator, generator_size, NULL))) return dh;
  DH_free(dh);
  return NULL;
}

/** What is wrong with the numbers: `DH_CHECK_...`, or minus one if that is not clear. */
int dh_check(const unsigned char *prime, int size, const unsigned char *generator, int generator_size) {
  DH *dh = dh_new(prime, size, generator, generator_size);
  int found = 0;
  if (!dh || DH_check(dh, &found) != 1) found = -1;
  DH_free(dh);
  return found;
}

/** A private and a public key. Without a private one, there will be a new one. */
BIO *dh_generate(const unsigned char *prime, int size, const unsigned char *generator, int generator_size, const unsigned char *secret, int secret_size) {
  DH *dh = dh_new(prime, size, generator, generator_size);
  int is_ok = dh && (!secret_size || DH_set0_key(dh, NULL, BN_bin2bn(secret, secret_size, NULL))) && DH_generate_key(dh);
  BIO *out = BIO_new(BIO_s_mem());
  const BIGNUM *numbers[2] = { NULL, NULL };
  if (is_ok) DH_get0_key(dh, &numbers[1], &numbers[0]);
  for (int index = 0; is_ok && index < 2; index++) {
    int length = BN_num_bytes(numbers[index]);
    unsigned char *bytes = OPENSSL_malloc(length + 1);
    is_ok = bytes && BN_bn2bin(numbers[index], bytes) == length && add(out, bytes, length);
    OPENSSL_clear_free(bytes, length);
  }
  DH_free(dh);
  return finish(out, is_ok);
}

/** What is wrong with the public key of the other side: `DH_CHECK_PUBKEY_...`, or minus one if that is not clear. */
int dh_check_other(const unsigned char *prime, int size, const unsigned char *generator, int generator_size, const unsigned char *other, int other_size) {
  DH *dh = dh_new(prime, size, generator, generator_size);
  BIGNUM *number = BN_bin2bn(other, other_size, NULL);
  int found = 0;
  if (!dh || !number || DH_check_pub_key(dh, number, &found) != 1) found = -1;
  BN_free(number);
  DH_free(dh);
  return found;
}

BIO *dh_secret(const unsigned char *prime, int size, const unsigned char *secret, int secret_size, const unsigned char *other, int other_size) {
  BIGNUM *p = BN_bin2bn(prime, size, NULL), *own = BN_bin2bn(secret, secret_size, BN_secure_new()), *peer = BN_bin2bn(other, other_size, NULL), *shared = BN_secure_new();
  BN_CTX *context = BN_CTX_new();
  BIO *out = p && own && peer && BN_mod_exp_mont_consttime(shared, peer, own, p, context, NULL) == 1 ? write_number(shared, BN_num_bytes(p)) : NULL;
  BN_CTX_free(context);
  BN_free(p);
  BN_clear_free(own);
  BN_free(peer);
  BN_clear_free(shared);
  return out;
}

// --- Secrets from passwords -----------------------------------------------------------------------------------------

BIO *hkdf(const char *digest, const void *secret, int size, const void *salt, int salt_size, const void *info, int info_size, int length) {
  static const unsigned char no_salt[EVP_MAX_MD_SIZE];
  const EVP_MD *md = EVP_get_digestbyname(digest);
  unsigned char first[EVP_MAX_MD_SIZE];
  unsigned first_size = sizeof first;
  if (!HMAC(md, salt_size ? salt : no_salt, salt_size ? salt_size : EVP_MD_get_size(md), secret, size, first, &first_size)) return NULL;
  EVP_KDF *kdf = EVP_KDF_fetch(NULL, OSSL_KDF_NAME_HKDF, NULL);
  EVP_KDF_CTX *context = kdf ? EVP_KDF_CTX_new(kdf) : NULL;
  int mode = EVP_KDF_HKDF_MODE_EXPAND_ONLY;
  OSSL_PARAM params[] = {
    OSSL_PARAM_construct_int(OSSL_KDF_PARAM_MODE, &mode),
    OSSL_PARAM_construct_utf8_string(OSSL_KDF_PARAM_DIGEST, (char *)EVP_MD_get0_name(md), 0),
    OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_KEY, first, first_size),
    info_size ? OSSL_PARAM_construct_octet_string(OSSL_KDF_PARAM_INFO, (void *)info, info_size) : OSSL_PARAM_construct_end(),
    OSSL_PARAM_END,
  };
  unsigned char *bytes = OPENSSL_malloc(length + 1);
  int is_ok = bytes && context && EVP_KDF_derive(context, bytes, length, params) == 1;
  EVP_KDF_CTX_free(context);
  EVP_KDF_free(kdf);
  OPENSSL_cleanse(first, sizeof first);
  return give(bytes, length, is_ok);
}

BIO *pbkdf2(const char *digest, const char *secret, int size, const void *salt, int salt_size, int rounds, int length) {
  unsigned char *bytes = OPENSSL_malloc(length + 1);
  return give(bytes, length, bytes && PKCS5_PBKDF2_HMAC(secret, size, salt, salt_size, rounds, EVP_get_digestbyname(digest), length, bytes) == 1);
}

/** Without a length, it only says whether the numbers are possible. */
BIO *scrypt(const char *secret, int size, const void *salt, int salt_size, unsigned n, unsigned r, unsigned p, double most, int length) {
  unsigned char *bytes = length ? OPENSSL_malloc(length) : NULL;
  return give(bytes, length, EVP_PBE_scrypt(secret, size, salt, salt_size, n, r, p, (uint64_t)most, bytes, length) == 1);
}

// --- Primes -------------------------------------------------------------------------------------------------------------

/** Returns minus one, minus two or minus three for wishes that nobody can fulfil, see `RandomPrimeTraits`. */
int prime_check_wishes(int bits, const unsigned char *step, int step_size, const unsigned char *rest, int rest_size) {
  BIGNUM *a = BN_bin2bn(step, step_size, NULL), *b = BN_bin2bn(rest, rest_size, NULL);
  int result = step_size && BN_num_bits(a) > bits ? -1 : step_size && rest_size && BN_cmp(a, b) <= 0 ? -2 : 0;
  BN_free(a);
  BN_free(b);
  return result;
}

BIO *prime_new(int bits, int is_safe, const unsigned char *step, int step_size, const unsigned char *rest, int rest_size) {
  BIGNUM *prime = BN_secure_new(), *a = step_size ? BN_bin2bn(step, step_size, NULL) : NULL, *b = rest_size ? BN_bin2bn(rest, rest_size, NULL) : NULL;
  BIO *out = BN_generate_prime_ex(prime, bits, is_safe, a, b, NULL) ? write_number(prime, (bits + 7) / 8) : NULL;
  BN_clear_free(prime);
  BN_free(a);
  BN_free(b);
  return out;
}

int prime_check(const unsigned char *data, int size, int checks) {
  BIGNUM *number = BN_bin2bn(data, size, NULL);
  BN_CTX *context = BN_CTX_new();
  int least = BN_num_bits(number) > 2048 ? 128 : 64, result = 1;
  for (int left = checks; result == 1; left -= least) {
    result = BN_check_prime(number, context, NULL);
    if (left <= least) break;
  }
  BN_CTX_free(context);
  BN_free(number);
  return result;
}
