// What openssl.c, keys.c and crypto.c share: bytes that go to JavaScript, and passwords.
#pragma once
#include <openssl/bio.h>
#include <openssl/evp.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

/** Gives a list one more part: its size and its bytes. */
static inline int add(BIO *out, const void *data, int size) {
  return BIO_write(out, &size, 4) == 4 && (size <= 0 || BIO_write(out, data, size) == size);
}

/** Returns what has been written, or nothing if `is_ok` is not true. */
static inline BIO *finish(BIO *out, int is_ok) {
  if (is_ok) return out;
  BIO_free(out);
  return NULL;
}

/** Returns bytes as they are, and forgets them here. */
static inline BIO *give(unsigned char *bytes, size_t size, int is_ok) {
  BIO *out = BIO_new(BIO_s_mem());
  is_ok = is_ok && (!size || BIO_write(out, bytes, size) == (int)size);
  OPENSSL_clear_free(bytes, size);
  return finish(out, is_ok);
}

struct password { const char *text; int size; };

/** A key with a password asks for it here. Without one, nobody else is asked. */
static inline int give_password(char *to, int most, int is_writing, void *data) {
  struct password *password = data;
  if (!password || !password->text || password->size > most) return -1;
  memcpy(to, password->text, password->size);
  return password->size;
}
