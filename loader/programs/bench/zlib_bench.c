// Compresses and decompresses text with zlib.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "zlib.h"

#define SIZE (1 << 18)

int main(void) {
  static const char *words[] = {
      "the", "container", "kernel", "of", "and", "memory", "process", "a", "to", "signal",
      "browser", "image", "layer", "volume", "in", "network", "is", "file", "socket", "thread",
      "that", "stack", "page", "worker", "for", "terminal", "it", "database", "server", "with",
      "0x7f", "1024"};
  unsigned char *text = malloc(SIZE), *back = malloc(SIZE);
  uLongf bound = compressBound(SIZE);
  unsigned char *packed = malloc(bound);
  unsigned seed = 12345;
  size_t length = 0;
  while (length < SIZE) {
    seed = seed * 1103515245u + 12345u;
    const char *word = words[(seed >> 16) % 32];
    size_t n = strlen(word);
    if (length + n + 1 > SIZE) n = SIZE - length - 1;
    memcpy(text + length, word, n);
    length += n;
    text[length++] = (seed >> 24) % 11 == 0 ? '\n' : ' ';
  }
  unsigned long check = 0;
  uLongf total = 0;
  for (int round = 0; round < 2; round++) {
    uLongf packed_size = bound, back_size = SIZE;
    text[round] ^= 1;
    if (compress2(packed, &packed_size, text, SIZE, 6) != Z_OK) return 1;
    if (uncompress(back, &back_size, packed, packed_size) != Z_OK) return 2;
    if (back_size != SIZE || memcmp(text, back, SIZE)) return 3;
    check = crc32(check, packed, (uInt)packed_size);
    total += packed_size;
  }
  printf("zlib %lu %08lx\n", (unsigned long)total, check);
  return 0;
}
