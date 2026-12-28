// Brotli for src/codecs.ts.
#include <brotli/decode.h>
#include <brotli/encode.h>

// The same places as in zlib's z_stream.
struct stream { const uint8_t *next_in; size_t avail_in; size_t total_in; uint8_t *next_out; size_t avail_out; };

BrotliEncoderState *encoder_new(void) { return BrotliEncoderCreateInstance(0, 0, 0); }
BrotliDecoderState *decoder_new(void) { return BrotliDecoderCreateInstance(0, 0, 0); }

int encoder_run(BrotliEncoderState *state, struct stream *stream, int operation) {
  return BrotliEncoderCompressStream(state, operation, &stream->avail_in, &stream->next_in, &stream->avail_out, &stream->next_out, 0);
}

int decoder_run(BrotliDecoderState *state, struct stream *stream) {
  return BrotliDecoderDecompressStream(state, &stream->avail_in, &stream->next_in, &stream->avail_out, &stream->next_out, 0);
}

BrotliEncoderPreparedDictionary *encoder_dictionary(BrotliEncoderState *state, const uint8_t *data, size_t size) {
  BrotliEncoderPreparedDictionary *made =
      BrotliEncoderPrepareDictionary(BROTLI_SHARED_DICTIONARY_RAW, size, data, BROTLI_MAX_QUALITY, 0, 0, 0);
  if (made && !BrotliEncoderAttachPreparedDictionary(state, made)) {
    BrotliEncoderDestroyPreparedDictionary(made);
    return 0;
  }
  return made;
}

int decoder_dictionary(BrotliDecoderState *state, const uint8_t *data, size_t size) {
  return BrotliDecoderAttachDictionary(state, BROTLI_SHARED_DICTIONARY_RAW, size, data);
}

const char *decoder_error(BrotliDecoderState *state) { return BrotliDecoderErrorString(BrotliDecoderGetErrorCode(state)); }
