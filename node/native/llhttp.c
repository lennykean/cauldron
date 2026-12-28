// The parser for HTTP. It needs answers in the middle of its work, so it calls the two functions below. They are in
// src/bindings/http_parser.ts, and never throw.
#include <stdlib.h>
// What it has for WebAssembly already does not tell about everything that Node wants to know.
#undef __wasm__
#include "api.c"

/** Something has happened. */
__attribute__((import_module("parser"), import_name("event"))) int on_event(llhttp_t *parser, int kind);
/** A piece of something. */
__attribute__((import_module("parser"), import_name("piece")))
int on_piece(llhttp_t *parser, int kind, const char *at, size_t size);

enum { BEGIN, HEADERS_COMPLETE, COMPLETE, CHUNK, URL = 0, STATUS, FIELD, VALUE, EXTENSION, BODY };

static int begin(llhttp_t *parser) { return on_event(parser, BEGIN); }
static int headers_complete(llhttp_t *parser) { return on_event(parser, HEADERS_COMPLETE); }
static int complete(llhttp_t *parser) { return on_event(parser, COMPLETE); }
static int chunk(llhttp_t *parser) { return on_event(parser, CHUNK); }
static int url(llhttp_t *parser, const char *at, size_t size) { return on_piece(parser, URL, at, size); }
static int status(llhttp_t *parser, const char *at, size_t size) { return on_piece(parser, STATUS, at, size); }
static int field(llhttp_t *parser, const char *at, size_t size) { return on_piece(parser, FIELD, at, size); }
static int value(llhttp_t *parser, const char *at, size_t size) { return on_piece(parser, VALUE, at, size); }
static int extension(llhttp_t *parser, const char *at, size_t size) { return on_piece(parser, EXTENSION, at, size); }
static int body(llhttp_t *parser, const char *at, size_t size) { return on_piece(parser, BODY, at, size); }

static const llhttp_settings_t settings = {
  .on_message_begin = begin,
  .on_url = url,
  .on_status = status,
  .on_header_field = field,
  .on_header_value = value,
  .on_chunk_extension_name = extension,
  .on_chunk_extension_value = extension,
  .on_headers_complete = headers_complete,
  .on_body = body,
  .on_message_complete = complete,
  .on_chunk_header = chunk,
  .on_chunk_complete = chunk,
};

/** The bits of `lenient` are those that Node gives to JavaScript as `kLenient...`. */
void parser_init(llhttp_t *parser, int type, unsigned lenient) {
  llhttp_init(parser, type, &settings);
  void (*const set[])(llhttp_t *, int) = {
    llhttp_set_lenient_headers, llhttp_set_lenient_chunked_length, llhttp_set_lenient_keep_alive,
    llhttp_set_lenient_transfer_encoding, llhttp_set_lenient_version, llhttp_set_lenient_data_after_close,
    llhttp_set_lenient_optional_lf_after_cr, llhttp_set_lenient_optional_crlf_after_chunk,
    llhttp_set_lenient_optional_cr_before_lf, llhttp_set_lenient_spaces_after_chunk_size,
    llhttp_set_lenient_header_value_relaxed,
  };
  for (unsigned bit = 0; bit < sizeof set / sizeof *set; bit++) if (lenient & 1u << bit) set[bit](parser, 1);
}

llhttp_t *parser_new(void) { return calloc(1, sizeof(llhttp_t)); }
