// Public and private keys for src/bindings/keys.ts: crypto_keys.cc, crypto_rsa.cc, crypto_ec.cc and the parts of
// ncrypto.cc that they use.
#include <limits.h>
#include <openssl/core_names.h>
#include <openssl/decoder.h>
#include <openssl/dh.h>
#include <openssl/dsa.h>
#include <openssl/ec.h>
#include <openssl/encoder.h>
#include <openssl/err.h>
#include <openssl/param_build.h>
#include <openssl/pem.h>
#include <openssl/rsa.h>
#include <openssl/x509.h>
#include "parts.h"

/** `EVPKeyPointer::PKEncodingType`, see `kKeyEncoding...` */
enum { PKCS1, PKCS8, SPKI, SEC1 };

/** The place in the list `KINDS` of keys.ts, or minus one. */
int key_kind(EVP_PKEY *key) {
  static const char *const kinds[] = { "RSA", "RSA-PSS", "DSA", "DH", "EC", "ED25519", "ED448", "X25519", "X448" };
  for (int kind = 0; kind < (int)(sizeof kinds / sizeof *kinds); kind++) if (EVP_PKEY_is_a(key, kinds[kind])) return kind;
  return -1;
}

// --- Reading ----------------------------------------------------------------------------------------------------------

/** Where the content of a sequence starts, and how much of it there is. Zero if the bytes are no sequence. */
static size_t sequence(const unsigned char *data, size_t size, size_t *content) {
  if (size < 2 || data[0] != 0x30) return 0;
  size_t start = 2, length = data[1];
  if (length & 0x80) {
    size_t count = length & 0x7f;
    if (count + 2 > size || count > sizeof length) return 0;
    length = 0;
    for (size_t at = 0; at < count; at++) length = length << 8 | data[2 + at];
    start += count;
  }
  *content = length < size - start ? length : size - start;
  return start;
}

/** A key without a password starts with a number, and one with a password with the way how it is encrypted. */
static int is_encrypted(const unsigned char *data, size_t size) {
  size_t content, start = sequence(data, size, &content);
  return start && content >= 1 && data[start] != 2;
}

/** Whether bytes in the form PKCS#1 are a private key: the first number is a version, and not a product of primes. */
int key_is_private_pkcs1(const unsigned char *data, int size) {
  size_t content, start = sequence(data, size, &content);
  return start && content >= 3 && data[start] == 2 && data[start + 1] == 1 && !(data[start + 2] & 0xfe);
}

/** Notes about errors that are there already count as errors of this key, as in Node. */
EVP_PKEY *key_parse_private(const void *data, int size, int is_pem, int form, const char *password, int password_size, int has_password) {
  struct password given = { has_password ? password : NULL, password_size };
  BIO *in = BIO_new_mem_buf(data, size);
  EVP_PKEY *key = NULL;
  if (is_pem) key = PEM_read_bio_PrivateKey(in, NULL, give_password, &given);
  else if (form != PKCS8) key = d2i_PrivateKey_bio(in, NULL);
  else if (is_encrypted(data, size)) key = d2i_PKCS8PrivateKey_bio(in, NULL, give_password, &given);
  else {
    PKCS8_PRIV_KEY_INFO *info = d2i_PKCS8_PRIV_KEY_INFO_bio(in, NULL);
    if (info) key = EVP_PKCS82PKEY(info);
    PKCS8_PRIV_KEY_INFO_free(info);
  }
  BIO_free(in);
  if (key && ERR_peek_error()) {
    EVP_PKEY_free(key);
    return NULL;
  }
  return key;
}

/** Whether the first error says that there is no password. */
int key_wants_password(void) {
  unsigned long error = ERR_peek_error();
  return ERR_GET_LIB(error) == ERR_LIB_PEM && ERR_GET_REASON(error) == PEM_R_BAD_PASSWORD_READ;
}

/** A public key in the form PKCS#1, and in no other. OpenSSL's own function would also take others. */
static EVP_PKEY *parse_rsa_public(const unsigned char **data, long size) {
  EVP_PKEY *key = NULL;
  size_t left = size;
  OSSL_DECODER_CTX *builder = OSSL_DECODER_CTX_new_for_pkey(&key, "DER", "type-specific", "RSA", EVP_PKEY_PUBLIC_KEY, NULL, NULL);
  OSSL_DECODER *decoder = OSSL_DECODER_fetch(NULL, "RSA", "input=der,structure=type-specific");
  OSSL_DECODER_CTX *context = OSSL_DECODER_CTX_new();
  int is_ok = builder && decoder && context
    && OSSL_DECODER_CTX_add_decoder(context, decoder) == 1
    && OSSL_DECODER_CTX_set_input_type(context, "DER") == 1
    && OSSL_DECODER_CTX_set_selection(context, EVP_PKEY_PUBLIC_KEY) == 1
    && OSSL_DECODER_CTX_set_construct(context, OSSL_DECODER_CTX_get_construct(builder)) == 1
    && OSSL_DECODER_CTX_set_construct_data(context, OSSL_DECODER_CTX_get_construct_data(builder)) == 1
    && OSSL_DECODER_from_data(context, data, &left) == 1;
  OSSL_DECODER_CTX_free(context);
  OSSL_DECODER_free(decoder);
  OSSL_DECODER_CTX_free(builder);
  if (is_ok) return key;
  EVP_PKEY_free(key);
  return NULL;
}

static EVP_PKEY *parse_spki(const unsigned char **data, long size) { return d2i_PUBKEY(NULL, data, size); }

static EVP_PKEY *parse_certificate(const unsigned char **data, long size) {
  X509 *cert = d2i_X509(NULL, data, size);
  EVP_PKEY *key = cert ? X509_get_pubkey(cert) : NULL;
  X509_free(cert);
  return key;
}

EVP_PKEY *key_parse_public(const unsigned char *data, int size, int is_pem, int form) {
  if (!is_pem) return form == PKCS1 ? parse_rsa_public(&data, size) : parse_spki(&data, size);
  static const struct { const char *name; EVP_PKEY *(*parse)(const unsigned char **, long); } ways[] = {
    { "PUBLIC KEY", parse_spki }, { "RSA PUBLIC KEY", parse_rsa_public }, { "CERTIFICATE", parse_certificate },
  };
  EVP_PKEY *key = NULL;
  for (int way = 0; way < 3 && !key; way++) {
    BIO *in = BIO_new_mem_buf(data, size);
    unsigned char *der = NULL;
    long length;
    ERR_set_mark();
    int is_there = PEM_bytes_read_bio(&der, &length, NULL, ways[way].name, in, give_password, NULL) == 1;
    ERR_pop_to_mark();
    const unsigned char *at = der;
    if (is_there) key = ways[way].parse(&at, length);
    OPENSSL_free(der);
    BIO_free(in);
  }
  return key;
}

/** `kind` is one with a raw form: Ed25519 and its family. */
EVP_PKEY *key_from_raw(const char *kind, const unsigned char *data, int size, int is_private) {
  return is_private ? EVP_PKEY_new_raw_private_key_ex(NULL, kind, NULL, data, size) : EVP_PKEY_new_raw_public_key_ex(NULL, kind, NULL, data, size);
}

/** Makes a key from what `builder` has collected, and frees that. */
static EVP_PKEY *build(OSSL_PARAM_BLD *builder, int is_ok, const char *kind, int selection) {
  EVP_PKEY *key = NULL;
  EVP_PKEY_CTX *context = EVP_PKEY_CTX_new_from_name(NULL, kind, NULL);
  OSSL_PARAM *params = is_ok ? OSSL_PARAM_BLD_to_param(builder) : NULL;
  if (!context || !params || EVP_PKEY_fromdata_init(context) != 1 || EVP_PKEY_fromdata(context, &key, selection, params) != 1) key = NULL;
  OSSL_PARAM_free(params);
  OSSL_PARAM_BLD_free(builder);
  EVP_PKEY_CTX_free(context);
  return key;
}

/** `list` has the numbers n and e, and for a private key also d, p, q, dp, dq and qi. */
EVP_PKEY *key_from_rsa(const unsigned char *list, int size) {
  static const char *const names[] = {
    OSSL_PKEY_PARAM_RSA_N, OSSL_PKEY_PARAM_RSA_E, OSSL_PKEY_PARAM_RSA_D, OSSL_PKEY_PARAM_RSA_FACTOR1, OSSL_PKEY_PARAM_RSA_FACTOR2,
    OSSL_PKEY_PARAM_RSA_EXPONENT1, OSSL_PKEY_PARAM_RSA_EXPONENT2, OSSL_PKEY_PARAM_RSA_COEFFICIENT1,
  };
  BIGNUM *numbers[8] = { 0 };
  OSSL_PARAM_BLD *builder = OSSL_PARAM_BLD_new();
  int count = 0, is_ok = 1;
  for (int at = 0; at + 4 <= size && count < 8; count++) {
    int length;
    memcpy(&length, list + at, 4);
    numbers[count] = BN_bin2bn(list + at + 4, length, NULL);
    is_ok = is_ok && numbers[count] && OSSL_PARAM_BLD_push_BN(builder, names[count], numbers[count]);
    at += 4 + length;
  }
  if (count == 8) {
    BN_CTX *context = BN_CTX_new();
    BIGNUM *product = BN_new();
    is_ok = is_ok && BN_mul(product, numbers[3], numbers[4], context) && !BN_cmp(product, numbers[0]);
    BN_free(product);
    BN_CTX_free(context);
  }
  EVP_PKEY *key = build(builder, is_ok, "RSA", count == 8 ? EVP_PKEY_KEYPAIR : EVP_PKEY_PUBLIC_KEY);
  for (int index = 0; index < 8; index++) BN_clear_free(numbers[index]);
  return key;
}

// --- Elliptic curves ---------------------------------------------------------------------------------------------------

/** The number of a curve, by a name of NIST or OpenSSL. Zero if there is none. */
int curve_find(const char *name) {
  int number = EC_curve_nist2nid(name);
  return number ? number : OBJ_sn2nid(name);
}
const char *curve_name(int number) { return OBJ_nid2sn(number); }
/** Whether it is a curve for `EC`, and not something else with a name. */
int curve_exists(int number) {
  EC_GROUP *group = EC_GROUP_new_by_curve_name(number);
  EC_GROUP_free(group);
  return group != NULL;
}

/** Writes a point in one of the forms, if it is on the curve. */
static BIO *write_point(const EC_GROUP *group, const EC_POINT *point, int form) {
  unsigned char *bytes = NULL;
  size_t size = EC_POINT_point2buf(group, point, form, &bytes, NULL);
  return give(bytes, size, size > 0);
}

BIO *curve_convert(int number, const unsigned char *data, int size, int form) {
  EC_GROUP *group = EC_GROUP_new_by_curve_name(number);
  EC_POINT *point = group ? EC_POINT_new(group) : NULL;
  BIO *out = point && EC_POINT_oct2point(group, point, data, size, NULL) ? write_point(group, point, form) : NULL;
  EC_POINT_free(point);
  EC_GROUP_free(group);
  return out;
}

/** The public key that belongs to a private one, which has to be a number between zero and the order of the curve. */
BIO *curve_public(int number, const unsigned char *data, int size, int form) {
  EC_GROUP *group = EC_GROUP_new_by_curve_name(number);
  EC_POINT *point = group ? EC_POINT_new(group) : NULL;
  BIGNUM *secret = BN_secure_new();
  BIO *out = NULL;
  if (point && BN_bin2bn(data, size, secret)) {
    BN_set_flags(secret, BN_FLG_CONSTTIME);
    if (!BN_is_zero(secret) && BN_cmp(secret, EC_GROUP_get0_order(group)) < 0 && EC_POINT_mul(group, point, secret, NULL, NULL, NULL)) {
      out = write_point(group, point, form);
    }
  }
  BN_clear_free(secret);
  EC_POINT_free(point);
  EC_GROUP_free(group);
  return out;
}

/** How many bytes a private key of a curve has. */
int curve_size(int number) {
  EC_GROUP *group = EC_GROUP_new_by_curve_name(number);
  int size = group ? (EC_GROUP_order_bits(group) + 7) / 8 : 0;
  EC_GROUP_free(group);
  return size;
}
/** How many bytes a coordinate has. */
int curve_width(int number) {
  EC_GROUP *group = EC_GROUP_new_by_curve_name(number);
  int size = group ? (EC_GROUP_get_degree(group) + 7) / 8 : 0;
  EC_GROUP_free(group);
  return size;
}

/** `point` is checked already, by one of the functions above. Without a private key, `secret_size` is zero. */
EVP_PKEY *key_from_ec(int number, const unsigned char *point, int size, const unsigned char *secret, int secret_size) {
  OSSL_PARAM_BLD *builder = OSSL_PARAM_BLD_new();
  BIGNUM *private = secret_size ? BN_bin2bn(secret, secret_size, BN_secure_new()) : NULL;
  int is_ok = OSSL_PARAM_BLD_push_utf8_string(builder, OSSL_PKEY_PARAM_GROUP_NAME, OBJ_nid2sn(number), 0)
    && OSSL_PARAM_BLD_push_octet_string(builder, OSSL_PKEY_PARAM_PUB_KEY, point, size)
    && (!secret_size || (private && OSSL_PARAM_BLD_push_BN_pad(builder, OSSL_PKEY_PARAM_PRIV_KEY, private, curve_size(number))));
  EVP_PKEY *key = build(builder, is_ok, "EC", private ? EVP_PKEY_KEYPAIR : EVP_PKEY_PUBLIC_KEY);
  BN_clear_free(private);
  return key;
}

int key_check(EVP_PKEY *key, int is_private) {
  EVP_PKEY_CTX *context = EVP_PKEY_CTX_new_from_pkey(NULL, key, NULL);
  int is_ok = context && (is_private ? EVP_PKEY_private_check(context) : EVP_PKEY_public_check(context)) == 1;
  EVP_PKEY_CTX_free(context);
  return is_ok;
}

// --- What a key says ----------------------------------------------------------------------------------------------------

/** One of its numbers, with zeros in front if it is shorter than `size`. */
BIO *key_number(EVP_PKEY *key, const char *name, int size) {
  BIGNUM *number = NULL;
  if (!EVP_PKEY_get_bn_param(key, name, &number)) return NULL;
  int length = BN_num_bytes(number);
  if (length < size) length = size;
  unsigned char *bytes = OPENSSL_malloc(length + 1);
  int is_ok = bytes && BN_bn2binpad(number, bytes, length) == length;
  BN_clear_free(number);
  return give(bytes, length, is_ok);
}

/** One of its texts. */
BIO *key_text(EVP_PKEY *key, const char *name) {
  char text[128];
  size_t size;
  if (!EVP_PKEY_get_utf8_string_param(key, name, text, sizeof text, &size)) return NULL;
  BIO *out = BIO_new(BIO_s_mem());
  return finish(out, BIO_write(out, text, size) == (int)size);
}

/** The number of its curve, or zero. */
int key_curve(EVP_PKEY *key) {
  char name[128];
  return EVP_PKEY_get_group_name(key, name, sizeof name, NULL) ? OBJ_sn2nid(name) : 0;
}

/** The point of a key of a curve, in the form in which the key has it. */
BIO *key_point(EVP_PKEY *key) {
  unsigned char *point = NULL;
  size_t size = EVP_PKEY_get1_encoded_public_key(key, &point);
  return give(point, size, size > 0);
}

BIO *key_raw(EVP_PKEY *key, int is_private) {
  int (*get)(const EVP_PKEY *, unsigned char *, size_t *) = is_private ? EVP_PKEY_get_raw_private_key : EVP_PKEY_get_raw_public_key;
  size_t size = 0;
  if (!get(key, NULL, &size)) return NULL;
  unsigned char *bytes = OPENSSL_malloc(size);
  return give(bytes, size, bytes && get(key, bytes, &size));
}

/** What a key for RSA-PSS allows: a hash, the hash for its mask, and the size of the salt. Nothing if it allows all. */
BIO *key_pss(EVP_PKEY *key) {
  int salt = 0;
  if (EVP_PKEY_get_int_param(key, OSSL_PKEY_PARAM_RSA_PSS_SALTLEN, &salt) != 1 || salt < 0) return NULL;
  BIO *out = BIO_new(BIO_s_mem());
  static const char *const names[] = { OSSL_PKEY_PARAM_RSA_DIGEST, OSSL_PKEY_PARAM_RSA_MGF1_DIGEST };
  for (int index = 0; index < 2; index++) {
    char name[80];
    const char *digest = "sha1";
    if (EVP_PKEY_get_utf8_string_param(key, names[index], name, sizeof name, NULL) == 1) {
      const EVP_MD *md = EVP_get_digestbyname(name);
      if (md) digest = OBJ_nid2ln(EVP_MD_get_type(md));
    }
    add(out, digest, strlen(digest));
  }
  add(out, &salt, 4);
  return out;
}

// --- Writing ----------------------------------------------------------------------------------------------------------

static int encode(BIO *out, const EVP_PKEY *key, int selection, int is_pem, const char *structure, const EVP_CIPHER *cipher, struct password password) {
  OSSL_ENCODER_CTX *context = OSSL_ENCODER_CTX_new_for_pkey(key, selection, is_pem ? "PEM" : "DER", structure, NULL);
  int is_ok = context && OSSL_ENCODER_CTX_get_num_encoders(context)
    && (!cipher || (OSSL_ENCODER_CTX_set_cipher(context, EVP_CIPHER_get0_name(cipher), NULL) == 1
      && OSSL_ENCODER_CTX_set_passphrase(context, (const unsigned char *)password.text, password.size) == 1))
    && OSSL_ENCODER_to_bio(context, out) == 1;
  OSSL_ENCODER_CTX_free(context);
  return is_ok;
}

struct der { const unsigned char *data; size_t size; };
static int write_der(const void *data, unsigned char **to) {
  const struct der *der = data;
  if (to) {
    memcpy(*to, der->data, der->size);
    *to += der->size;
  }
  return der->size;
}

/** The older form with an empty password, which the encoder above does not take. */
static int encode_with_nothing(BIO *out, const EVP_PKEY *key, const char *structure, const char *label, const EVP_CIPHER *cipher) {
  unsigned char *data = NULL;
  struct der der = { NULL, 0 };
  OSSL_ENCODER_CTX *context = OSSL_ENCODER_CTX_new_for_pkey(key, OSSL_KEYMGMT_SELECT_ALL, "DER", structure, NULL);
  int is_ok = context && OSSL_ENCODER_to_data(context, &data, &der.size) == 1;
  der.data = data;
  is_ok = is_ok && PEM_ASN1_write_bio(write_der, label, out, &der, cipher, (const unsigned char *)"", 0, NULL, NULL) == 1;
  OPENSSL_clear_free(data, der.size);
  OSSL_ENCODER_CTX_free(context);
  return is_ok;
}

BIO *key_write_private(EVP_PKEY *key, int is_pem, int form, const EVP_CIPHER *cipher, const char *text, int size) {
  BIO *out = BIO_new(BIO_s_mem());
  struct password password = { text, size };
  if (form == PKCS8) {
    return finish(out, (is_pem ? PEM_write_bio_PKCS8PrivateKey : i2d_PKCS8PrivateKey_bio)(out, key, cipher, text, size, NULL, NULL) == 1);
  }
  int is_rsa = form == PKCS1;
  if (!EVP_PKEY_is_a(key, is_rsa ? "RSA" : "EC")) return finish(out, 0);
  const char *structure = is_rsa ? "pkcs1" : "type-specific";
  if (!is_pem) cipher = NULL;
  return finish(out, cipher && !size
    ? encode_with_nothing(out, key, structure, is_rsa ? PEM_STRING_RSA : PEM_STRING_ECPRIVATEKEY, cipher)
    : encode(out, key, OSSL_KEYMGMT_SELECT_ALL, is_pem, structure, cipher, password));
}

/** PKCS#8 with the public key in it, also if the key came without one. */
BIO *key_write_ec(EVP_PKEY *key) {
  EVP_PKEY *copy = EVP_PKEY_dup(key);
  BIO *out = BIO_new(BIO_s_mem());
  int is_ok = copy && EVP_PKEY_set_int_param(copy, OSSL_PKEY_PARAM_EC_INCLUDE_PUBLIC, 1) && i2d_PKCS8PrivateKey_bio(out, copy, NULL, NULL, 0, NULL, NULL) == 1;
  EVP_PKEY_free(copy);
  return finish(out, is_ok);
}

BIO *key_write_public(EVP_PKEY *key, int is_pem, int form) {
  BIO *out = BIO_new(BIO_s_mem());
  if (form == PKCS1) {
    struct password none = { 0 };
    return finish(out, EVP_PKEY_is_a(key, "RSA") && encode(out, key, OSSL_KEYMGMT_SELECT_PUBLIC_KEY, is_pem, "pkcs1", NULL, none));
  }
  if (!is_pem) return finish(out, i2d_PUBKEY_bio(out, key) == 1);
  X509_PUBKEY *info = NULL;
  int is_ok = X509_PUBKEY_set(&info, key) == 1 && PEM_write_bio_X509_PUBKEY(out, info) == 1;
  X509_PUBKEY_free(info);
  return finish(out, is_ok);
}

// --- New keys -----------------------------------------------------------------------------------------------------------

/** Makes a key, or the numbers that several keys share, and frees the context. */
static EVP_PKEY *generate(EVP_PKEY_CTX *context, int is_ok) {
  EVP_PKEY *key = NULL;
  if (!is_ok || EVP_PKEY_generate(context, &key) <= 0) key = NULL;
  EVP_PKEY_CTX_free(context);
  return key;
}

/** Makes a key with the numbers of `shared`, and frees them. */
static EVP_PKEY *generate_from(EVP_PKEY *shared) {
  if (!shared) return NULL;
  EVP_PKEY_CTX *context = EVP_PKEY_CTX_new_from_pkey(NULL, shared, NULL);
  EVP_PKEY *key = generate(context, context && EVP_PKEY_keygen_init(context) > 0);
  EVP_PKEY_free(shared);
  return key;
}

EVP_PKEY *key_generate(const char *kind) {
  EVP_PKEY_CTX *context = EVP_PKEY_CTX_new_from_name(NULL, kind, NULL);
  return generate(context, context && EVP_PKEY_keygen_init(context) > 0);
}

/** Some hash functions have no number by which a key could name them. */
static int has_number(const EVP_MD *md) {
  return EVP_MD_get_type(md) && OBJ_length(OBJ_nid2obj(EVP_MD_get_type(md)));
}

EVP_PKEY *key_generate_rsa(int is_pss, int bits, unsigned exponent, const char *digest, const char *mask, int salt) {
  EVP_PKEY_CTX *context = EVP_PKEY_CTX_new_from_name(NULL, is_pss ? "RSA-PSS" : "RSA", NULL);
  int is_ok = context && EVP_PKEY_keygen_init(context) > 0 && EVP_PKEY_CTX_set_rsa_keygen_bits(context, bits) > 0;
  if (is_ok && exponent != 0x10001) {
    BIGNUM *number = BN_new();
    is_ok = BN_set_word(number, exponent) && EVP_PKEY_CTX_set1_rsa_keygen_pubexp(context, number) > 0;
    BN_free(number);
  }
  if (is_ok && is_pss) {
    const EVP_MD *md = digest ? EVP_get_digestbyname(digest) : NULL;
    const EVP_MD *mask_md = mask ? EVP_get_digestbyname(mask) : md;
    if (salt < 0 && md) salt = EVP_MD_get_size(md);
    is_ok = (!md || (has_number(md) && EVP_PKEY_CTX_set_rsa_pss_keygen_md(context, md) > 0))
      && (!mask_md || (has_number(mask_md) && EVP_PKEY_CTX_set_rsa_pss_keygen_mgf1_md(context, mask_md) > 0))
      && (salt < 0 || EVP_PKEY_CTX_set_rsa_pss_keygen_saltlen(context, salt) > 0);
  }
  return generate(context, is_ok);
}

EVP_PKEY *key_generate_ec(int curve, int is_explicit) {
  EVP_PKEY_CTX *context = EVP_PKEY_CTX_new_from_name(NULL, "EC", NULL);
  OSSL_PARAM params[] = {
    OSSL_PARAM_construct_utf8_string(OSSL_PKEY_PARAM_GROUP_NAME, (char *)OBJ_nid2sn(curve), 0),
    OSSL_PARAM_construct_utf8_string(OSSL_PKEY_PARAM_EC_ENCODING, is_explicit ? OSSL_PKEY_EC_ENCODING_EXPLICIT : OSSL_PKEY_EC_ENCODING_GROUP, 0),
    OSSL_PARAM_END,
  };
  return generate_from(generate(context, context && EVP_PKEY_paramgen_init(context) > 0 && EVP_PKEY_CTX_set_params(context, params) == 1));
}

/** Without a size for the second prime, `divisor` is minus one. */
EVP_PKEY *key_generate_dsa(int bits, int divisor) {
  EVP_PKEY_CTX *context = EVP_PKEY_CTX_new_from_name(NULL, "DSA", NULL);
  return generate_from(generate(context, context && EVP_PKEY_paramgen_init(context) > 0
    && EVP_PKEY_CTX_set_dsa_paramgen_bits(context, bits) == 1
    && (divisor < 0 || EVP_PKEY_CTX_set_dsa_paramgen_q_bits(context, divisor) == 1)));
}

/** The numbers that both sides of Diffie-Hellman share: new ones, or those that somebody has given. */
EVP_PKEY *dh_from_bits(int bits, int generator) {
  EVP_PKEY_CTX *context = EVP_PKEY_CTX_new_from_name(NULL, "DH", NULL);
  return generate(context, context && EVP_PKEY_paramgen_init(context) > 0
    && EVP_PKEY_CTX_set_dh_paramgen_prime_len(context, bits) == 1 && EVP_PKEY_CTX_set_dh_paramgen_generator(context, generator) == 1);
}
EVP_PKEY *dh_from_prime(const unsigned char *prime, int size, const unsigned char *generator, int generator_size) {
  OSSL_PARAM_BLD *builder = OSSL_PARAM_BLD_new();
  BIGNUM *p = BN_bin2bn(prime, size, NULL), *g = BN_bin2bn(generator, generator_size, NULL);
  int is_ok = OSSL_PARAM_BLD_push_BN(builder, OSSL_PKEY_PARAM_FFC_P, p) && OSSL_PARAM_BLD_push_BN(builder, OSSL_PKEY_PARAM_FFC_G, g);
  EVP_PKEY *shared = build(builder, is_ok, "DH", EVP_PKEY_KEY_PARAMETERS);
  BN_free(p);
  BN_free(g);
  return shared;
}
EVP_PKEY *key_generate_dh(EVP_PKEY *shared) { return generate_from(shared); }
