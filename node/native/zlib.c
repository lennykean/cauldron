// zlib for src/codecs.ts. What Node's node_zlib.cc does around it is there.
#include <stdlib.h>
#include "zlib.h"

z_stream *zlib_new(void) { return calloc(1, sizeof(z_stream)); }

int zlib_deflate_init(z_stream *stream, int level, int bits, int memory, int strategy) {
  return deflateInit2(stream, level, Z_DEFLATED, bits, memory, strategy);
}

int zlib_inflate_init(z_stream *stream, int bits) { return inflateInit2(stream, bits); }
