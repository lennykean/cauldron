// OpenSSL for src/openssl.ts. Here is what C can do better than JavaScript: macros, structures and callbacks. What
// Node's crypto_context.cc, crypto_tls.cc, crypto_x509.cc and ncrypto.cc do around it is partly here and partly there.
//
// The library sees no system: random numbers and the time come from the functions below, and certificates come as
// bytes. So it cannot find a file with settings or certificates that nobody has thought of.
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include <openssl/core_names.h>
#include <openssl/ec.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/pem.h>
#include <openssl/pkcs12.h>
#include <openssl/rand.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>
#include <crypto/rand.h>
#include "parts.h"

#define ASK(name) __attribute__((import_module("openssl"), import_name(#name)))

/** Fills memory with random bytes of the browser. It throws if it cannot, and nothing goes on. */
ASK(random) void ask_random(void *to, size_t size);
/** Milliseconds since 1970. */
ASK(now) double ask_now(void);
// What happens to the connection that src/bindings/tls_wrap.ts works on at the moment. None of these throws.
ASK(handshake) void ask_handshake(int is_done);
ASK(hello) int ask_hello(const char *name, int name_size, const unsigned char *session, size_t session_size, int has_ticket);
ASK(certificate) int ask_certificate(const char *name, int wants_status);
ASK(session) void ask_session(SSL_SESSION *session);
ASK(resume) SSL_SESSION *ask_resume(void);
ASK(protocol) int ask_protocol(const unsigned char *offered, unsigned size);
ASK(status) int ask_status(void);
ASK(secret_line) void ask_secret_line(const char *line);
ASK(server_key) int ask_server_key(const char *identity, unsigned char *key, unsigned most);
ASK(client_key) int ask_client_key(const char *hint, char *identity, unsigned most_identity, unsigned char *key, unsigned most);

// --- Time and random numbers ------------------------------------------------------------------------------------

// Whoever asks the C library for the time comes here, see nothing.c.
int wosix_clock_gettime(int clock, struct { int64_t seconds; uint32_t nanoseconds; } *time) {
  double now = ask_now();
  time->seconds = now / 1000;
  time->nanoseconds = (now - time->seconds * 1000.0) * 1e6;
  return 0;
}

static int random_bytes(unsigned char *to, int size) {
  if (size < 0) return 0;
  ask_random(to, size);
  return 1;
}
static int random_status(void) { return 1; }
static const RAND_METHOD random_method = { .bytes = random_bytes, .pseudorand = random_bytes, .status = random_status };

// OpenSSL has a generator of its own, too. Nothing uses its numbers, but whoever makes a long key for RSA asks how good it
// is, and then it wants a seed. These take the place of rand_unix.c.
size_t ossl_pool_acquire_entropy(RAND_POOL *pool) {
  size_t size = ossl_rand_pool_bytes_needed(pool, 1);
  unsigned char *to = ossl_rand_pool_add_begin(pool, size);
  if (to) {
    ask_random(to, size);
    ossl_rand_pool_add_end(pool, size, 8 * size);
  }
  return ossl_rand_pool_entropy_available(pool);
}
int ossl_pool_add_nonce_data(RAND_POOL *pool) {
  unsigned char bytes[16];
  ask_random(bytes, sizeof bytes);
  return ossl_rand_pool_add(pool, bytes, sizeof bytes, 0);
}
int ossl_rand_pool_init(void) { return 1; }
void ossl_rand_pool_cleanup(void) {}
void ossl_rand_pool_keep_random_devices_open(int keep) {}

int start(void) {
  // Not one byte may come from anywhere else.
  return RAND_set_rand_method(&random_method) && OPENSSL_init_ssl(OPENSSL_INIT_NO_LOAD_CONFIG, NULL);
}

// --- Errors and bytes ---------------------------------------------------------------------------------------------

int error_library(unsigned long error) { return ERR_GET_LIB(error); }
int error_reason(unsigned long error) { return ERR_GET_REASON(error); }

static int keep_line(const char *line, size_t size, void *to) {
  BIO_reset(to);
  return BIO_write(to, line, size) > 0;
}

/** The last error with the place where it has happened. */
BIO *error_place(void) {
  BIO *out = BIO_new(BIO_s_mem());
  ERR_print_errors_cb(keep_line, out);
  return out;
}

int bio_size(BIO *bio) { return BIO_ctrl_pending(bio); }
char *bio_data(BIO *bio) {
  char *data;
  BIO_get_mem_data(bio, &data);
  return data;
}
/** Nobody is asked for a password. */
static int no_password(char *to, int most, int is_writing, void *_) { return 0; }

static EVP_PKEY *key_read_private(BIO *in, const char *text, int size) {
  // Without a password, Node tries an empty one here.
  struct password password = { text ? text : "", size };
  return PEM_read_bio_PrivateKey(in, NULL, give_password, &password);
}

// --- Certificates ---------------------------------------------------------------------------------------------------

X509 *cert_parse(const void *data, int size) {
  BIO *in = BIO_new_mem_buf(data, size);
  X509 *cert = PEM_read_bio_X509_AUX(in, NULL, no_password, NULL);
  if (!cert) {
    BIO_reset(in);
    cert = d2i_X509_bio(in, NULL);
  }
  BIO_free(in);
  return cert;
}

BIO *cert_pem(X509 *cert) {
  BIO *out = BIO_new(BIO_s_mem());
  return finish(out, PEM_write_bio_X509(out, cert) > 0);
}

BIO *cert_der(X509 *cert) {
  BIO *out = BIO_new(BIO_s_mem());
  return finish(out, i2d_X509_bio(out, cert) > 0);
}

static const X509_NAME *name_of(const X509 *cert, int is_issuer) {
  return is_issuer ? X509_get_issuer_name(cert) : X509_get_subject_name(cert);
}

/** `kX509NameFlagsMultiline` */
BIO *cert_name(X509 *cert, int is_issuer) {
  BIO *out = BIO_new(BIO_s_mem());
  return finish(out, X509_NAME_print_ex(out, name_of(cert, is_issuer), 0,
    ASN1_STRFLGS_ESC_2253 | ASN1_STRFLGS_ESC_CTRL | ASN1_STRFLGS_UTF8_CONVERT | XN_FLAG_SEP_MULTILINE | XN_FLAG_FN_SN) >= 0);
}

/** An identifier as text. Without a name, its numbers. */
static int write_object(BIO *out, const ASN1_OBJECT *object, int no_name, int is_part) {
  int size = object ? OBJ_obj2txt(NULL, 0, object, no_name) : 0;
  if (size <= 0) return 0;
  char *text = malloc(size + 1);
  int is_ok = text && OBJ_obj2txt(text, size + 1, object, no_name) == size
    && (is_part ? add(out, text, size) : BIO_write(out, text, size) == size);
  free(text);
  return is_ok;
}

/** All parts of a name: what it is, and its value. A size of -1 stands for a value that is no text. */
BIO *cert_name_parts(X509 *cert, int is_issuer) {
  BIO *out = BIO_new(BIO_s_mem());
  const X509_NAME *name = name_of(cert, is_issuer);
  for (int index = 0; index < X509_NAME_entry_count(name); index++) {
    const X509_NAME_ENTRY *entry = X509_NAME_get_entry(name, index);
    const ASN1_OBJECT *object = X509_NAME_ENTRY_get_object(entry);
    const ASN1_STRING *value = X509_NAME_ENTRY_get_data(entry);
    int number = OBJ_obj2nid(object);
    const char *known = number == NID_undef ? NULL : OBJ_nid2sn(number);
    if (!(known ? add(out, known, strlen(known)) : write_object(out, object, 0, 1))) return finish(out, 0);
    switch (ASN1_STRING_type(value)) {
      case V_ASN1_UTF8STRING: case V_ASN1_NUMERICSTRING: case V_ASN1_PRINTABLESTRING: case V_ASN1_T61STRING:
      case V_ASN1_IA5STRING: case V_ASN1_UTCTIME: case V_ASN1_GENERALIZEDTIME: case V_ASN1_ISO64STRING:
      case V_ASN1_UNIVERSALSTRING: case V_ASN1_BMPSTRING: break;
      default: add(out, NULL, -1); continue;
    }
    unsigned char *text = NULL;
    int size = ASN1_STRING_to_UTF8(&text, value);
    if (size < 0) return finish(out, 0);
    add(out, text, size);
    OPENSSL_free(text);
  }
  return out;
}

// Names of a certificate, as one text. Node splits it again, and everything that a certificate says could be in there.
// So a name with a comma or a quote gets quotes around it, as in ncrypto.cc. Whoever changes this makes it possible
// that a certificate claims to be for another host.

static int is_plain(const unsigned char *name, int size, int is_utf8) {
  for (int at = 0; at < size; at++) {
    unsigned char c = name[at];
    if (c == '"' || c == '\\' || c == ',' || c == '\'' || c < ' ' || c == 0x7f || (!is_utf8 && c > '~')) return 0;
  }
  return 1;
}

static int write_name(BIO *out, const unsigned char *name, int size, int is_utf8, const char *prefix) {
  if (size < 0 || (!name && size)) return 0;
  int is_safe = is_plain(name, size, is_utf8);
  if (!is_safe && BIO_puts(out, "\"") < 0) return 0;
  if (prefix && BIO_printf(out, "%s:", prefix) < 0) return 0;
  if (is_safe) return !size || BIO_write(out, name, size) == size;
  for (int at = 0; at < size; at++) {
    unsigned char c = name[at];
    int done;
    if (c == '\\' || c == '"') done = BIO_printf(out, "\\%c", c);
    else if ((c >= ' ' && c != ',' && c <= '~') || (is_utf8 && c & 0x80)) done = BIO_write(out, &c, 1);
    else done = BIO_printf(out, "\\u00%02x", c);
    if (done <= 0) return 0;
  }
  return BIO_puts(out, "\"") > 0;
}

static int write_string(BIO *out, const ASN1_STRING *text, int is_utf8, const char *prefix) {
  return text && write_name(out, ASN1_STRING_get0_data(text), ASN1_STRING_length(text), is_utf8, prefix);
}

static int write_other_name(BIO *out, const OTHERNAME *name) {
  if (!name || !name->type_id || !name->value) return 0;
  const char *prefix = NULL;
  int is_utf8 = 1;
  switch (OBJ_obj2nid(name->type_id)) {
    case NID_id_on_SmtpUTF8Mailbox: prefix = "SmtpUTF8Mailbox"; break;
    case NID_XmppAddr: prefix = "XmppAddr"; break;
    case NID_SRVName: prefix = "SRVName"; is_utf8 = 0; break;
    case NID_ms_upn: prefix = "UPN"; break;
    case NID_NAIRealm: prefix = "NAIRealm"; break;
  }
  if (!prefix || name->value->type != (is_utf8 ? V_ASN1_UTF8STRING : V_ASN1_IA5STRING)) {
    return BIO_puts(out, "othername:<unsupported>") > 0;
  }
  return BIO_puts(out, "othername:") > 0 && write_string(out, name->value->value.asn1_string, is_utf8, prefix);
}

static int write_address(BIO *out, const ASN1_OCTET_STRING *address) {
  if (!address) return 0;
  const unsigned char *b = ASN1_STRING_get0_data(address);
  int size = ASN1_STRING_length(address);
  if (size == 4) return BIO_printf(out, "%d.%d.%d.%d", b[0], b[1], b[2], b[3]) > 0;
  if (size != 16) return BIO_printf(out, "<invalid length=%d>", size) > 0;
  for (int part = 0; part < 8; part++) {
    if (BIO_printf(out, part ? ":%X" : "%X", b[2 * part] << 8 | b[2 * part + 1]) <= 0) return 0;
  }
  return 1;
}

static int write_general_name(BIO *out, const GENERAL_NAME *name) {
  switch (name->type) {
    case GEN_DNS: return BIO_puts(out, "DNS:") > 0 && write_string(out, name->d.dNSName, 0, NULL);
    case GEN_EMAIL: return BIO_puts(out, "email:") > 0 && write_string(out, name->d.rfc822Name, 0, NULL);
    case GEN_URI: return BIO_puts(out, "URI:") > 0 && write_string(out, name->d.uniformResourceIdentifier, 0, NULL);
    case GEN_IPADD: return BIO_puts(out, "IP Address:") > 0 && write_address(out, name->d.iPAddress);
    case GEN_RID: return BIO_puts(out, "Registered ID:") > 0 && write_object(out, name->d.rid, 1, 0);
    case GEN_OTHERNAME: return write_other_name(out, name->d.otherName);
    case GEN_X400: return BIO_puts(out, "X400Name:<unsupported>") > 0;
    case GEN_EDIPARTY: return BIO_puts(out, "EdiPartyName:<unsupported>") > 0;
    case GEN_DIRNAME: {
      if (!name->d.dirn || BIO_puts(out, "DirName:") <= 0) return 0;
      BIO *text = BIO_new(BIO_s_mem());
      // `kX509NameFlagsRFC2253WithinUtf8JSON`
      int is_ok = X509_NAME_print_ex(text, name->d.dirn, 0, XN_FLAG_RFC2253 & ~ASN1_STRFLGS_ESC_MSB & ~ASN1_STRFLGS_ESC_CTRL) >= 0
        && write_name(out, (unsigned char *)bio_data(text), bio_size(text), 1, NULL);
      BIO_free(text);
      return is_ok;
    }
  }
  return 0;
}

/** Whether a certificate says something about other names. That it does so badly is another matter. */
int cert_has_names(X509 *cert) { return X509_get_ext_by_NID(cert, NID_subject_alt_name, -1) >= 0; }

BIO *cert_names(X509 *cert) {
  int place = X509_get_ext_by_NID(cert, NID_subject_alt_name, -1);
  GENERAL_NAMES *names = place < 0 ? NULL : X509V3_EXT_d2i(X509_get_ext(cert, place));
  if (!names) return NULL;
  BIO *out = BIO_new(BIO_s_mem());
  int count = sk_GENERAL_NAME_num(names);
  int is_ok = count > 0;
  for (int index = 0; is_ok && index < count; index++) {
    if (index) is_ok = BIO_puts(out, ", ") > 0;
    is_ok = is_ok && write_general_name(out, sk_GENERAL_NAME_value(names, index));
  }
  GENERAL_NAMES_free(names);
  return finish(out, is_ok);
}

BIO *cert_access(X509 *cert) {
  int place = X509_get_ext_by_NID(cert, NID_info_access, -1);
  AUTHORITY_INFO_ACCESS *list = place < 0 ? NULL : X509V3_EXT_d2i(X509_get_ext(cert, place));
  if (!list) return NULL;
  BIO *out = BIO_new(BIO_s_mem());
  int count = sk_ACCESS_DESCRIPTION_num(list);
  int is_ok = count > 0;
  for (int index = 0; is_ok && index < count; index++) {
    ACCESS_DESCRIPTION *item = sk_ACCESS_DESCRIPTION_value(list, index);
    if (index) is_ok = BIO_puts(out, "\n") > 0;
    is_ok = is_ok && write_object(out, item->method, 0, 0) && BIO_puts(out, " - ") > 0
      && write_general_name(out, item->location);
  }
  AUTHORITY_INFO_ACCESS_free(list);
  return finish(out, is_ok);
}

static const ASN1_TIME *time_of(const X509 *cert, int is_end) {
  return is_end ? X509_get0_notAfter(cert) : X509_get0_notBefore(cert);
}

BIO *cert_time(X509 *cert, int is_end) {
  BIO *out = BIO_new(BIO_s_mem());
  const ASN1_TIME *time = time_of(cert, is_end);
  return finish(out, ASN1_TIME_check(time) == 1 ? ASN1_TIME_print(out, time) > 0 : BIO_puts(out, "Bad time value") > 0);
}

/** Seconds since 1970, or no number. */
double cert_seconds(X509 *cert, int is_end) {
  struct tm time = {0};
  return ASN1_TIME_to_tm(time_of(cert, is_end), &time) == 1 ? (double)timegm(&time) : __builtin_nan("");
}

const char *cert_algorithm(X509 *cert) {
  int number = X509_get_signature_nid(cert);
  return number == NID_undef ? NULL : OBJ_nid2ln(number);
}

BIO *cert_algorithm_number(X509 *cert) {
  const X509_ALGOR *algorithm = NULL;
  const ASN1_OBJECT *object = NULL;
  X509_get0_signature(NULL, &algorithm, cert);
  if (algorithm) X509_ALGOR_get0(&object, NULL, NULL, algorithm);
  BIO *out = BIO_new(BIO_s_mem());
  return finish(out, write_object(out, object, 1, 0));
}

BIO *cert_serial(X509 *cert) {
  BIGNUM *number = ASN1_INTEGER_to_BN(X509_get_serialNumber(cert), NULL);
  char *text = number ? BN_bn2hex(number) : NULL;
  BN_free(number);
  if (!text) return NULL;
  BIO *out = BIO_new(BIO_s_mem());
  BIO_puts(out, text);
  OPENSSL_free(text);
  return out;
}

/** What it is for, as numbers of `extendedKeyUsage`. */
BIO *cert_usages(X509 *cert) {
  EXTENDED_KEY_USAGE *list = X509_get_ext_d2i(cert, NID_ext_key_usage, NULL, NULL);
  if (!list) return NULL;
  BIO *out = BIO_new(BIO_s_mem());
  int is_ok = 1;
  for (int index = 0; is_ok && index < sk_ASN1_OBJECT_num(list); index++) {
    is_ok = write_object(out, sk_ASN1_OBJECT_value(list, index), 1, 1);
  }
  EXTENDED_KEY_USAGE_free(list);
  return finish(out, is_ok);
}

BIO *cert_fingerprint(X509 *cert, const char *digest) {
  unsigned char hash[EVP_MAX_MD_SIZE];
  unsigned size = 0;
  if (!X509_digest(cert, EVP_get_digestbyname(digest), hash, &size) || !size) return NULL;
  BIO *out = BIO_new(BIO_s_mem());
  return finish(out, BIO_write(out, hash, size) == (int)size);
}

int cert_is_ca(X509 *cert) { return X509_check_ca(cert) == 1; }
int cert_is_issued_by(X509 *cert, X509 *issuer) { return X509_check_issued(issuer, cert) == X509_V_OK; }

/** 1, 0, or less if something is wrong. */
static char *matched;
int cert_check_host(X509 *cert, const char *name, size_t size, unsigned flags) {
  OPENSSL_free(matched);
  matched = NULL;
  return X509_check_host(cert, name, size, flags, &matched);
}
/** The name in the certificate that has fitted. */
const char *cert_matched_host(void) { return matched; }

/** 'R' for RSA, 'E' for elliptic curves, 0 for all others and for keys that nobody can read. */
int cert_key_kind(X509 *cert) {
  EVP_PKEY *key = X509_get0_pubkey(cert);
  if (!key) return 0;
  if (EVP_PKEY_is_a(key, "RSA") || EVP_PKEY_is_a(key, "RSA-PSS")) return 'R';
  return EVP_PKEY_is_a(key, "EC") ? 'E' : 0;
}

/** RSA: the two numbers and the key itself. Elliptic curves: the point and the two names of the curve. */
BIO *cert_key_parts(X509 *cert) {
  EVP_PKEY *key = X509_get0_pubkey(cert);
  BIO *out = BIO_new(BIO_s_mem());
  if (cert_key_kind(cert) == 'R') {
    BIGNUM *n = NULL, *e = NULL;
    BIO *text = BIO_new(BIO_s_mem());
    int is_ok = EVP_PKEY_get_bn_param(key, OSSL_PKEY_PARAM_RSA_N, &n) && EVP_PKEY_get_bn_param(key, OSSL_PKEY_PARAM_RSA_E, &e);
    if (is_ok) {
      BN_print(text, n);
      add(out, bio_data(text), bio_size(text));
      BIO_reset(text);
      BIO_puts(text, "0x");
      BN_print(text, e);
      add(out, bio_data(text), bio_size(text));
      unsigned char *der = NULL;
      int size = i2d_PUBKEY(key, &der);
      is_ok = size > 0 && add(out, der, size);
      OPENSSL_free(der);
    }
    BN_free(n);
    BN_free(e);
    BIO_free(text);
    return finish(out, is_ok);
  }
  unsigned char *point = NULL;
  size_t size = EVP_PKEY_get1_encoded_public_key(key, &point);
  char group[80] = "";
  if (!size) return finish(out, 0);
  add(out, point, size);
  OPENSSL_free(point);
  EVP_PKEY_get_group_name(key, group, sizeof group, NULL);
  int number = OBJ_txt2nid(group);
  const char *names[] = { number ? OBJ_nid2sn(number) : NULL, number ? EC_curve_nid2nist(number) : NULL };
  for (int index = 0; index < 2; index++) add(out, names[index], names[index] ? (int)strlen(names[index]) : -1);
  return out;
}

int cert_key_bits(X509 *cert) { return EVP_PKEY_get_bits(X509_get0_pubkey(cert)); }

/** The key of a certificate. The caller owns it. */
EVP_PKEY *cert_key(X509 *cert) { return X509_get_pubkey(cert); }
/** Whether a private key belongs to a certificate, and whether a public one has signed it. */
int cert_has_key(X509 *cert, EVP_PKEY *key) { return X509_check_private_key(cert, key) == 1; }
int cert_is_signed_by(X509 *cert, EVP_PKEY *key) { return X509_verify(cert, key) == 1; }

// --- Who is trusted -----------------------------------------------------------------------------------------------------

/** All that Node trusts by itself, from its own source. */
static const char *const roots[] = {
#define NODE_WANT_INTERNALS 1
#include "node_root_certs.h"
};

int root_count(void) { return sizeof roots / sizeof *roots; }
const char *root_text(int index) { return roots[index]; }

/** Adds all certificates of a text. Returns how many there were, or minus one if a part of it is broken. */
int store_add(X509_STORE *store, const void *data, int size) {
  BIO *in = BIO_new_mem_buf(data, size);
  int count = 0;
  ERR_set_mark();
  for (X509 *cert; (cert = PEM_read_bio_X509(in, NULL, no_password, NULL)); count++) {
    X509_STORE_add_cert(store, cert);
    X509_free(cert);
  }
  BIO_free(in);
  unsigned long error = ERR_peek_last_error();
  if (ERR_GET_LIB(error) == ERR_LIB_PEM && ERR_GET_REASON(error) == PEM_R_NO_START_LINE) {
    ERR_pop_to_mark();
    return count;
  }
  ERR_clear_last_mark();
  return -1;
}

int store_add_roots(X509_STORE *store) {
  for (int index = 0; index < root_count(); index++) {
    if (store_add(store, roots[index], strlen(roots[index])) != 1) return 0;
  }
  return 1;
}

/** All certificates of a text as PEM, one after the other. If a part of it is broken, there is an error afterwards. */
BIO *certs_split(const void *data, int size) {
  BIO *out = BIO_new(BIO_s_mem());
  BIO *in = BIO_new_mem_buf(data, size);
  ERR_clear_error();
  for (X509 *cert; (cert = PEM_read_bio_X509(in, NULL, no_password, NULL)); X509_free(cert)) {
    BIO *text = cert_pem(cert);
    add(out, bio_data(text), bio_size(text));
    BIO_free(text);
  }
  unsigned long error = ERR_peek_last_error();
  if (ERR_GET_LIB(error) == ERR_LIB_PEM && ERR_GET_REASON(error) == PEM_R_NO_START_LINE) ERR_clear_error();
  BIO_free(in);
  return out;
}

/** Digests of keys that nobody may trust, whatever else says so: `kBlockedSPKIs` in Node's crypto_context.cc. */
static const unsigned char blocked[][32] = {
#include "blocked-keys.h"
};

/** 0 if a key is fine, 1 if it is blocked, -1 if nobody can say. */
static int check_key(X509 *cert) {
  unsigned char *key = NULL, digest[32];
  unsigned size = 0;
  int length = i2d_X509_PUBKEY(X509_get_X509_PUBKEY(cert), &key);
  if (length <= 0) return -1;
  int is_ok = EVP_Digest(key, length, digest, &size, EVP_sha256(), NULL);
  OPENSSL_free(key);
  if (!is_ok || size != sizeof digest) return -1;
  for (unsigned index = 0; index < sizeof blocked / sizeof *blocked; index++) {
    if (!memcmp(digest, blocked[index], sizeof digest)) return 1;
  }
  return 0;
}

static int check_keys(const STACK_OF(X509) *certs, X509 **which, int *depth) {
  for (int index = 0; certs && index < sk_X509_num(certs); index++) {
    int result = check_key(sk_X509_value(certs, index));
    if (!result) continue;
    *which = sk_X509_value(certs, index);
    *depth = index;
    return result;
  }
  return 0;
}

/** `CertVerifyCallback`: what OpenSSL says about a chain, and in addition no blocked key in it. */
static int check_chain(X509_STORE_CTX *check, void *_) {
  int is_ok = X509_verify_cert(check) > 0;
  X509 *which = NULL;
  int depth = 0;
  int result = check_keys(X509_STORE_CTX_get0_chain(check), &which, &depth);
  if (!result && !(is_ok && X509_STORE_CTX_get_error(check) == X509_V_OK)) {
    which = X509_STORE_CTX_get0_cert(check);
    result = which ? check_key(which) : 0;
    if (!result) result = check_keys(X509_STORE_CTX_get0_untrusted(check), &which, &depth);
  }
  if (!result) return is_ok;
  X509_STORE_CTX_set_error(check, result > 0 ? X509_V_ERR_CERT_REVOKED : X509_V_ERR_UNSPECIFIED);
  X509_STORE_CTX_set_error_depth(check, depth);
  X509_STORE_CTX_set_current_cert(check, which);
  SSL *ssl = X509_STORE_CTX_get_ex_data(check, SSL_get_ex_data_X509_STORE_CTX_idx());
  SSL_verify_cb go_on = ssl ? SSL_get_verify_callback(ssl) : NULL;
  return go_on ? go_on(0, check) != 0 : 0;
}

/** Who has issued a certificate, if we trust them. */
static X509 *find_issuer(SSL_CTX *ctx, X509 *cert) {
  X509_STORE_CTX *look = X509_STORE_CTX_new();
  X509 *issuer = NULL;
  if (!X509_STORE_CTX_init(look, SSL_CTX_get_cert_store(ctx), NULL, NULL)
    || X509_STORE_CTX_get1_issuer(&issuer, look, cert) != 1) issuer = NULL;
  X509_STORE_CTX_free(look);
  return issuer;
}

// --- `SecureContext` ------------------------------------------------------------------------------------------------------

struct context {
  SSL_CTX *ctx;
  X509 *cert, *issuer;
  /** Its name, the key for the digest, and the key for the cipher. */
  unsigned char ticket[48];
};

static int start_digest(EVP_MAC_CTX *digest, const unsigned char *key) {
  char name[] = "SHA256";
  OSSL_PARAM settings[] = { OSSL_PARAM_construct_utf8_string(OSSL_MAC_PARAM_DIGEST, name, 0), OSSL_PARAM_construct_end() };
  return EVP_MAC_init(digest, key, 16, settings) == 1;
}

/** `TicketCompatibilityCallback` */
static int ticket_key(SSL *ssl, unsigned char *name, unsigned char *iv, EVP_CIPHER_CTX *cipher, EVP_MAC_CTX *digest, int is_new) {
  struct context *context = SSL_CTX_get_app_data(SSL_get_SSL_CTX(ssl));
  const unsigned char *key = context->ticket + 32;
  if (is_new) {
    memcpy(name, context->ticket, 16);
    return RAND_bytes(iv, 16) == 1 && EVP_EncryptInit_ex(cipher, EVP_aes_128_cbc(), NULL, key, iv) > 0
      && start_digest(digest, context->ticket + 16) ? 1 : -1;
  }
  if (memcmp(name, context->ticket, 16)) return 0;
  return EVP_DecryptInit_ex(cipher, EVP_aes_128_cbc(), NULL, key, iv) > 0
    && start_digest(digest, context->ticket + 16) ? 1 : -1;
}

// What a connection asks. Node checks certificates after the handshake, in JavaScript, so these only listen.

static int read_u16(const unsigned char *at) { return at[0] << 8 | at[1]; }

/** Reads the name of the host from the first message of a client. Returns its size, or -1 if something is wrong. */
static int read_server_name(const unsigned char *data, size_t size, const char **name) {
  if (size < 2 || (size_t)read_u16(data) > size - 2) return -1;
  int list = read_u16(data);
  data += 2;
  if (list < 3 || data[0] != TLSEXT_NAMETYPE_host_name) return -1;
  int length = read_u16(data + 1);
  if (length + 3 != list || !length || length > TLSEXT_MAXLEN_host_name || memchr(data + 3, 0, length)) return -1;
  *name = (const char *)data + 3;
  return length;
}

static int on_hello(SSL *ssl, int *alert, void *_) {
  const unsigned char *data, *session;
  size_t size;
  const char *name = NULL;
  int length = SSL_client_hello_get0_ext(ssl, TLSEXT_TYPE_server_name, &data, &size) == 1 ? read_server_name(data, size, &name) : 0;
  *alert = length < 0 ? SSL_AD_DECODE_ERROR : SSL_AD_ILLEGAL_PARAMETER;
  if (length < 0) return SSL_CLIENT_HELLO_ERROR;
  size_t session_size = SSL_client_hello_get0_session_id(ssl, &session);
  int has_ticket = SSL_client_hello_get0_ext(ssl, TLSEXT_TYPE_session_ticket, &data, &size) == 1 && size > 0;
  int answer = ask_hello(name, length, session, session_size, has_ticket);
  return answer > 0 ? SSL_CLIENT_HELLO_SUCCESS : answer ? SSL_CLIENT_HELLO_ERROR : SSL_CLIENT_HELLO_RETRY;
}

static int on_session(SSL *ssl, SSL_SESSION *session) {
  ask_session(session);
  return 0;
}

static SSL_SESSION *on_resume(SSL *ssl, const unsigned char *id, int size, int *is_copy) {
  *is_copy = 0;
  return ask_resume();
}

static int on_server_name(SSL *ssl, int *alert, void *_) { return SSL_TLSEXT_ERR_OK; }
static int on_status(SSL *ssl, void *_) { return ask_status(); }
static void on_secret_line(const SSL *ssl, const char *line) { ask_secret_line(line); }

static int on_certificate(SSL *ssl, void *_) {
  if (!SSL_is_server(ssl)) return 1;
  return ask_certificate(SSL_get_servername(ssl, TLSEXT_NAMETYPE_host_name), SSL_get_tlsext_status_type(ssl) == TLSEXT_STATUSTYPE_ocsp);
}

static void on_info(const SSL *ssl, int where, int _) {
  if (where & SSL_CB_HANDSHAKE_START) ask_handshake(0);
  if (where & SSL_CB_HANDSHAKE_DONE && !SSL_renegotiate_pending((SSL *)ssl)) ask_handshake(1);
}

static int on_protocol(SSL *ssl, const unsigned char **out, unsigned char *out_size, const unsigned char *in, unsigned size, void *_) {
  int at = ask_protocol(in, size);
  if (at == -1) return SSL_TLSEXT_ERR_NOACK;
  if (at < 0 || (unsigned)at >= size || at + 1u + in[at] > size) return SSL_TLSEXT_ERR_ALERT_FATAL;
  *out = in + at + 1;
  *out_size = in[at];
  return SSL_TLSEXT_ERR_OK;
}

static unsigned on_server_key(SSL *ssl, const char *identity, unsigned char *key, unsigned most) {
  return ask_server_key(identity, key, most);
}

static unsigned on_client_key(SSL *ssl, const char *hint, char *identity, unsigned most_identity, unsigned char *key, unsigned most) {
  return ask_client_key(hint, identity, most_identity, key, most);
}

/** Any connection is allowed at first, see `verifyError` in tls_wrap.ts. */
static int on_check(int is_ok, X509_STORE_CTX *_) { return 1; }

struct context *context_new(int kind, int min, int max) {
  struct context *context = calloc(1, sizeof *context);
  SSL_CTX *ctx = SSL_CTX_new(kind == 1 ? TLS_server_method() : kind == 2 ? TLS_client_method() : TLS_method());
  if (!ctx || !SSL_CTX_set_min_proto_version(ctx, min) || !SSL_CTX_set_max_proto_version(ctx, max)
    || RAND_bytes(context->ticket, sizeof context->ticket) != 1) {
    SSL_CTX_free(ctx);
    free(context);
    return NULL;
  }
  context->ctx = ctx;
  SSL_CTX_set_app_data(ctx, context);
  SSL_CTX_set_cert_verify_callback(ctx, check_chain, NULL);
  SSL_CTX_set_options(ctx, SSL_OP_NO_SSLv2 | SSL_OP_NO_SSLv3 | SSL_OP_ALLOW_CLIENT_RENEGOTIATION);
  SSL_CTX_clear_mode(ctx, SSL_MODE_NO_AUTO_CHAIN);
  SSL_CTX_set_session_cache_mode(ctx, SSL_SESS_CACHE_CLIENT | SSL_SESS_CACHE_SERVER | SSL_SESS_CACHE_NO_INTERNAL
    | SSL_SESS_CACHE_NO_AUTO_CLEAR);
  SSL_CTX_set_tlsext_ticket_key_evp_cb(ctx, ticket_key);
  SSL_CTX_set_client_hello_cb(ctx, on_hello, NULL);
  SSL_CTX_sess_set_new_cb(ctx, on_session);
  SSL_CTX_sess_set_get_cb(ctx, on_resume);
  SSL_CTX_set_tlsext_status_cb(ctx, on_status);
  SSL_CTX_set_tlsext_servername_callback(ctx, on_server_name);
  return context;
}

void context_free(struct context *context) {
  SSL_CTX_free(context->ctx);
  X509_free(context->cert);
  X509_free(context->issuer);
  OPENSSL_cleanse(context, sizeof *context);
  free(context);
}

X509 *context_cert(struct context *context, int is_issuer) { return is_issuer ? context->issuer : context->cert; }
unsigned char *context_ticket(struct context *context) { return context->ticket; }
int context_has_cert(struct context *context) { return SSL_CTX_get0_certificate(context->ctx) != NULL; }

/** `SSL_CTX_use_certificate_chain` of Node: the certificate, and those that it stands on. */
static int use_chain(struct context *context, X509 *cert, STACK_OF(X509) *others) {
  SSL_CTX *ctx = context->ctx;
  if (!SSL_CTX_use_certificate(ctx, cert)) return 0;
  SSL_CTX_clear_extra_chain_certs(ctx);
  X509 *issuer = NULL;
  for (int index = 0; index < sk_X509_num(others); index++) {
    X509 *other = sk_X509_value(others, index);
    if (!SSL_CTX_add1_chain_cert(ctx, other)) return 0;
    if (!issuer && X509_check_issued(other, cert) == X509_V_OK) issuer = other;
  }
  X509_free(context->cert);
  X509_free(context->issuer);
  context->issuer = issuer ? X509_dup(issuer) : find_issuer(ctx, cert);
  context->cert = X509_dup(cert);
  return 1;
}

int context_set_cert(struct context *context, const void *data, int size) {
  ERR_clear_error();
  BIO *in = BIO_new_mem_buf(data, size);
  X509 *cert = PEM_read_bio_X509_AUX(in, NULL, no_password, NULL);
  STACK_OF(X509) *others = sk_X509_new_null();
  int is_ok = cert != NULL;
  if (is_ok) {
    for (X509 *other; (other = PEM_read_bio_X509(in, NULL, no_password, NULL)); ) sk_X509_push(others, other);
    unsigned long error = ERR_peek_last_error();
    is_ok = ERR_GET_LIB(error) == ERR_LIB_PEM && ERR_GET_REASON(error) == PEM_R_NO_START_LINE;
    if (is_ok) ERR_clear_error();
  }
  is_ok = is_ok && use_chain(context, cert, others);
  sk_X509_pop_free(others, X509_free);
  X509_free(cert);
  BIO_free(in);
  return is_ok;
}

/** Returns 0, or which of the two steps has failed. */
int context_set_key(struct context *context, const void *data, int size, const char *password, int password_size) {
  BIO *in = BIO_new_mem_buf(data, size);
  EVP_PKEY *key = key_read_private(in, password, password_size);
  int result = !key ? 1 : SSL_CTX_use_PrivateKey(context->ctx, key) ? 0 : 2;
  EVP_PKEY_free(key);
  BIO_free(in);
  return result;
}

void context_set_store(struct context *context, X509_STORE *store) { SSL_CTX_set1_cert_store(context->ctx, store); }
X509_STORE *context_store(struct context *context) { return SSL_CTX_get_cert_store(context->ctx); }

void context_add_ca(struct context *context, const void *data, int size) {
  BIO *in = BIO_new_mem_buf(data, size);
  for (X509 *cert; (cert = PEM_read_bio_X509_AUX(in, NULL, no_password, NULL)); X509_free(cert)) {
    X509_STORE_add_cert(context_store(context), cert);
    SSL_CTX_add_client_CA(context->ctx, cert);
  }
  BIO_free(in);
  ERR_clear_error();
}

int context_add_crl(struct context *context, const void *data, int size) {
  BIO *in = BIO_new_mem_buf(data, size);
  X509_CRL *list = PEM_read_bio_X509_CRL(in, NULL, no_password, NULL);
  BIO_free(in);
  if (!list) return 0;
  X509_STORE_add_crl(context_store(context), list);
  X509_STORE_set_flags(context_store(context), X509_V_FLAG_CRL_CHECK | X509_V_FLAG_CRL_CHECK_ALL);
  X509_CRL_free(list);
  return 1;
}

/** What `source` has, or only its lists of revoked certificates. */
static int copy_store(X509_STORE *source, X509_STORE *to, int only_lists) {
  STACK_OF(X509_OBJECT) *objects = X509_STORE_get1_objects(source);
  int is_ok = objects != NULL;
  for (int index = 0; is_ok && index < sk_X509_OBJECT_num(objects); index++) {
    X509_OBJECT *object = sk_X509_OBJECT_value(objects, index);
    int type = X509_OBJECT_get_type(object);
    if (type == X509_LU_X509 && !only_lists) is_ok = X509_STORE_add_cert(to, X509_OBJECT_get0_X509(object)) == 1;
    if (type == X509_LU_CRL) is_ok = X509_STORE_add_crl(to, X509_OBJECT_get0_X509_CRL(object)) == 1;
  }
  sk_X509_OBJECT_pop_free(objects, X509_OBJECT_free);
  return is_ok;
}

/** `GetStoreWithCRLs`: a store like `source`, with the lists of a context in addition. */
X509_STORE *store_with_lists(X509_STORE *source, struct context *lists) {
  X509_STORE *store = X509_STORE_new();
  if (copy_store(source, store, 0) && copy_store(context_store(lists), store, 1)
    && X509_STORE_set1_param(store, X509_STORE_get0_param(source))
    && X509_STORE_set_flags(store, X509_V_FLAG_CRL_CHECK | X509_V_FLAG_CRL_CHECK_ALL)) return store;
  X509_STORE_free(store);
  return NULL;
}

/** Returns 0, or which step has failed. */
int context_set_pfx(struct context *context, const void *data, int size, const char *password) {
  BIO *in = BIO_new_mem_buf(data, size);
  PKCS12 *bundle = d2i_PKCS12_bio(in, NULL);
  EVP_PKEY *key = NULL;
  X509 *cert = NULL;
  STACK_OF(X509) *others = NULL;
  int result = !bundle || !PKCS12_parse(bundle, password, &key, &cert, &others) ? 1 : !key ? 2 : !cert ? 3 : 0;
  if (!others) others = sk_X509_new_null();
  if (!result && (!use_chain(context, cert, others) || !SSL_CTX_use_PrivateKey(context->ctx, key))) result = 1;
  for (int index = 0; !result && index < sk_X509_num(others); index++) {
    X509_STORE_add_cert(context_store(context), sk_X509_value(others, index));
    SSL_CTX_add_client_CA(context->ctx, sk_X509_value(others, index));
  }
  sk_X509_pop_free(others, X509_free);
  X509_free(cert);
  EVP_PKEY_free(key);
  PKCS12_free(bundle);
  BIO_free(in);
  return result;
}

int context_set_ciphers(struct context *context, const char *list) { return SSL_CTX_set_cipher_list(context->ctx, list); }
int context_set_suites(struct context *context, const char *list) { return SSL_CTX_set_ciphersuites(context->ctx, list); }
int context_set_signatures(struct context *context, const char *list) { return SSL_CTX_set1_sigalgs_list(context->ctx, list); }
int context_set_groups(struct context *context, const char *list) { return SSL_CTX_set1_groups_list(context->ctx, list); }
void context_set_options(struct context *context, double options) { SSL_CTX_set_options(context->ctx, (uint64_t)(int64_t)options); }
void context_set_version(struct context *context, int is_max, int version) {
  if (is_max) SSL_CTX_set_max_proto_version(context->ctx, version);
  else SSL_CTX_set_min_proto_version(context->ctx, version);
}
int context_version(struct context *context, int is_max) {
  return is_max ? SSL_CTX_get_max_proto_version(context->ctx) : SSL_CTX_get_min_proto_version(context->ctx);
}
int context_set_session_id(struct context *context, const unsigned char *id, unsigned size) {
  return SSL_CTX_set_session_id_context(context->ctx, id, size);
}
void context_set_timeout(struct context *context, int seconds) { SSL_CTX_set_timeout(context->ctx, seconds); }
void context_tell_secrets(struct context *context) { SSL_CTX_set_keylog_callback(context->ctx, on_secret_line); }

/** Without `data`, OpenSSL chooses. Returns the size of the prime, 0 if there is none, or -1 for an error. */
int context_set_dh(struct context *context, const void *data, int size) {
  if (!data) return SSL_CTX_set_dh_auto(context->ctx, 1) ? 4096 : -1;
  BIO *in = BIO_new_mem_buf(data, size);
  EVP_PKEY *key = PEM_read_bio_Parameters(in, NULL);
  BIO_free(in);
  ERR_clear_error();
  int bits = key && EVP_PKEY_is_a(key, "DH") ? EVP_PKEY_get_bits(key) : 0;
  if (bits >= 1024 && SSL_CTX_set0_tmp_dh_pkey(context->ctx, key)) return bits;
  EVP_PKEY_free(key);
  return bits >= 1024 ? -1 : bits;
}

// --- `TLSWrap` ----------------------------------------------------------------------------------------------------------------

SSL *tls_new(struct context *context, int is_server) {
  SSL *ssl = SSL_new(context->ctx);
  if (!ssl) return NULL;
  SSL_set_bio(ssl, BIO_new(BIO_s_mem()), BIO_new(BIO_s_mem()));
  SSL_set_verify(ssl, SSL_VERIFY_NONE, on_check);
  SSL_set_mode(ssl, SSL_MODE_RELEASE_BUFFERS | SSL_MODE_AUTO_RETRY);
  SSL_set_info_callback(ssl, on_info);
  SSL_set_cert_cb(ssl, on_certificate, NULL);
  if (is_server) SSL_set_accept_state(ssl);
  else SSL_set_connect_state(ssl);
  return ssl;
}

int tls_receive(SSL *ssl, const void *data, int size) { return BIO_write(SSL_get_rbio(ssl), data, size); }
int tls_pending(SSL *ssl) { return BIO_ctrl_pending(SSL_get_wbio(ssl)); }
int tls_send(SSL *ssl, void *to, int most) { return BIO_read(SSL_get_wbio(ssl), to, most); }

void tls_set_verify(SSL *ssl, int asks, int insists) {
  SSL_set_verify(ssl, asks ? SSL_VERIFY_PEER | (insists ? SSL_VERIFY_FAIL_IF_NO_PEER_CERT : 0) : SSL_VERIFY_NONE, on_check);
}
int tls_asks(SSL *ssl) { return SSL_get_verify_mode(ssl) & SSL_VERIFY_PEER; }
void tls_no_tickets(SSL *ssl) { SSL_set_options(ssl, SSL_OP_NO_TICKET); }
int tls_set_most(SSL *ssl, int size) { return SSL_set_max_send_fragment(ssl, size); }
int tls_set_name(SSL *ssl, const char *name) { return SSL_set_tlsext_host_name(ssl, name); }
void tls_choose_protocol(SSL *ssl) { SSL_CTX_set_alpn_select_cb(SSL_get_SSL_CTX(ssl), on_protocol, NULL); }
/** One of ours that they have offered as well. Returns its place in `offered`, or -2. */
int tls_common_protocol(const unsigned char *ours, unsigned our_size, const unsigned char *offered, unsigned size) {
  unsigned char *out, length;
  if (SSL_select_next_proto(&out, &length, ours, our_size, offered, size) != OPENSSL_NPN_NEGOTIATED) return -2;
  // It points into ours.
  for (unsigned at = 0; at < size; at += 1 + offered[at]) {
    if (offered[at] == length && !memcmp(offered + at + 1, out, length)) return at;
  }
  return -2;
}
BIO *tls_protocol(SSL *ssl) {
  const unsigned char *name;
  unsigned size;
  SSL_get0_alpn_selected(ssl, &name, &size);
  BIO *out = BIO_new(BIO_s_mem());
  if (size) BIO_write(out, name, size);
  return out;
}

void tls_use_keys(SSL *ssl) {
  SSL_set_psk_server_callback(ssl, on_server_key);
  SSL_set_psk_client_callback(ssl, on_client_key);
}

/** `verifyPeerCertificate`: what is wrong with the other side, 0 if nothing is, or -1 if it has shown no certificate. */
int tls_verdict(SSL *ssl) {
  if (SSL_get0_peer_certificate(ssl)) return SSL_get_verify_result(ssl);
  const SSL_CIPHER *cipher = SSL_get_current_cipher(ssl);
  const SSL_SESSION *session = SSL_get_session(ssl);
  int has_shared_key = (cipher && SSL_CIPHER_get_auth_nid(cipher) == NID_auth_psk)
    || (session && SSL_SESSION_get_protocol_version(session) == TLS1_3_VERSION && SSL_session_reused(ssl));
  return has_shared_key ? X509_V_OK : -1;
}

/** A certificate of the other side. The first one is its own. The caller has to free it. */
X509 *tls_peer_cert(SSL *ssl, int index) {
  X509 *cert = NULL;
  if (SSL_is_server(ssl)) {
    if (!index) return SSL_get1_peer_certificate(ssl);
    index--;
  }
  STACK_OF(X509) *chain = SSL_get_peer_cert_chain(ssl);
  if (chain && index < sk_X509_num(chain)) cert = sk_X509_value(chain, index);
  if (cert) X509_up_ref(cert);
  return cert;
}
X509 *tls_find_issuer(SSL *ssl, X509 *cert) { return find_issuer(SSL_get_SSL_CTX(ssl), cert); }

const char *tls_cipher(SSL *ssl, int which) {
  const SSL_CIPHER *cipher = SSL_get_current_cipher(ssl);
  if (!cipher) return NULL;
  return which == 0 ? SSL_CIPHER_get_name(cipher) : which == 1 ? SSL_CIPHER_standard_name(cipher) : SSL_CIPHER_get_version(cipher);
}

/** The key for this connection only. Returns its size in bits, and the name of its curve. Diffie-Hellman has none. */
int tls_shared_key(SSL *ssl, char *name, int most) {
  EVP_PKEY *key = NULL;
  *name = 0;
  if (!SSL_get_peer_tmp_key(ssl, &key) || !key) return 0;
  int bits = 0;
  if (EVP_PKEY_is_a(key, "DH")) {
    bits = EVP_PKEY_get_bits(key);
  } else if (EVP_PKEY_is_a(key, "EC") || EVP_PKEY_is_a(key, "X25519") || EVP_PKEY_is_a(key, "X448")) {
    char group[80] = "";
    EVP_PKEY_get_group_name(key, group, sizeof group, NULL);
    int number = OBJ_txt2nid(group);
    const char *text = EVP_PKEY_is_a(key, "EC") ? (number ? OBJ_nid2sn(number) : NULL) : EVP_PKEY_get0_type_name(key);
    if (text) {
      OPENSSL_strlcpy(name, text, most);
      bits = EVP_PKEY_get_bits(key);
    }
  }
  EVP_PKEY_free(key);
  return bits;
}

BIO *session_bytes(SSL_SESSION *session) {
  unsigned char *data = NULL;
  int size = session ? i2d_SSL_SESSION(session, &data) : 0;
  if (size <= 0) return NULL;
  BIO *out = BIO_new(BIO_s_mem());
  BIO_write(out, data, size);
  OPENSSL_free(data);
  return out;
}
BIO *session_id(SSL_SESSION *session) {
  unsigned size;
  const unsigned char *id = SSL_SESSION_get_id(session, &size);
  BIO *out = BIO_new(BIO_s_mem());
  BIO_write(out, id, size);
  return out;
}
SSL_SESSION *session_parse(const unsigned char *data, int size) { return d2i_SSL_SESSION(NULL, &data, size); }
BIO *tls_ticket(SSL *ssl) {
  const unsigned char *ticket = NULL;
  size_t size;
  SSL_SESSION *session = SSL_get_session(ssl);
  if (session) SSL_SESSION_get0_ticket(session, &ticket, &size);
  if (!ticket) return NULL;
  BIO *out = BIO_new(BIO_s_mem());
  BIO_write(out, ticket, size);
  return out;
}

/** The message that has ended the handshake, of one side. */
BIO *tls_finished(SSL *ssl, int of_peer) {
  char data[EVP_MAX_MD_SIZE];
  size_t size = of_peer ? SSL_get_peer_finished(ssl, data, sizeof data) : SSL_get_finished(ssl, data, sizeof data);
  if (!size) return NULL;
  BIO *out = BIO_new(BIO_s_mem());
  BIO_write(out, data, size);
  return out;
}

/** Signatures that both sides know, each as two names. */
BIO *tls_signatures(SSL *ssl) {
  BIO *out = BIO_new(BIO_s_mem());
  int count = SSL_get_shared_sigalgs(ssl, 0, NULL, NULL, NULL, NULL, NULL);
  for (int index = 0; index < count; index++) {
    int sign, hash;
    SSL_get_shared_sigalgs(ssl, index, &sign, &hash, NULL, NULL, NULL);
    const char *name;
    switch (sign) {
      case NID_rsaEncryption: name = "RSA"; break;
      case NID_rsassaPss: name = "RSA-PSS"; break;
      case NID_dsa: name = "DSA"; break;
      case NID_X9_62_id_ecPublicKey: name = "ECDSA"; break;
      case NID_ED25519: name = "Ed25519"; break;
      case NID_ED448: name = "Ed448"; break;
      default: name = OBJ_nid2sn(sign);
    }
    if (!name) name = "UNDEF";
    const char *digest = OBJ_nid2sn(hash);
    if (!digest) digest = "UNDEF";
    add(out, name, strlen(name));
    add(out, digest, strlen(digest));
  }
  return out;
}

BIO *tls_status(SSL *ssl) {
  const unsigned char *data;
  int size = SSL_get_tlsext_status_ocsp_resp(ssl, &data);
  if (!data || size < 0) return NULL;
  BIO *out = BIO_new(BIO_s_mem());
  BIO_write(out, data, size);
  return out;
}
int tls_set_status(SSL *ssl, const void *data, int size) {
  unsigned char *own = OPENSSL_memdup(data, size);
  if (SSL_set_tlsext_status_ocsp_resp(ssl, own, size)) return 1;
  OPENSSL_free(own);
  return 0;
}
void tls_ask_status(SSL *ssl) { SSL_set_tlsext_status_type(ssl, TLSEXT_STATUSTYPE_ocsp); }

/** `setSniContext`: uses the certificate of another context from now on. */
int tls_use_cert(SSL *ssl, struct context *context) {
  SSL_CTX *ctx = context->ctx;
  STACK_OF(X509) *chain = NULL;
  if (!SSL_CTX_get0_chain_certs(ctx, &chain)) return 0;
  SSL_certs_clear(ssl);
  return SSL_use_certificate(ssl, SSL_CTX_get0_certificate(ctx)) && SSL_use_PrivateKey(ssl, SSL_CTX_get0_privatekey(ctx))
    && (!chain || SSL_set1_chain(ssl, chain));
}
int tls_use_store(SSL *ssl, X509_STORE *store) { return SSL_set1_verify_cert_store(ssl, store); }
void tls_use_client_names(SSL *ssl, struct context *context) {
  SSL_set_client_CA_list(ssl, SSL_dup_CA_list(SSL_CTX_get_client_CA_list(context->ctx)));
}
X509_STORE *tls_store(SSL *ssl) { return SSL_CTX_get_cert_store(SSL_get_SSL_CTX(ssl)); }

/** All names of ciphers that a connection could use, without those of TLS 1.3. */
BIO *tls_ciphers(void) {
  SSL_CTX *ctx = SSL_CTX_new(TLS_method());
  SSL *ssl = SSL_new(ctx);
  BIO *out = BIO_new(BIO_s_mem());
  STACK_OF(SSL_CIPHER) *list = SSL_get_ciphers(ssl);
  for (int index = 0; index < sk_SSL_CIPHER_num(list); index++) {
    const char *name = SSL_CIPHER_get_name(sk_SSL_CIPHER_value(list, index));
    add(out, name, strlen(name));
  }
  SSL_free(ssl);
  SSL_CTX_free(ctx);
  return out;
}
