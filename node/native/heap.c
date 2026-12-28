// The little that a C library needs around it: memory, and moving bytes. So the modules import nothing.
#include <stddef.h>
#include <stdint.h>

extern unsigned char __heap_base;

// Blocks have sizes of 2^n or 1.5 * 2^n, with their class in front. Free ones wait in a list for their size. Codecs
// ask for the same few sizes again and again, so nothing has to be divided or joined.
enum { CLASSES = 64, FRONT = 16, PAGE = 65536 };
struct block { struct block *next; };
static struct block *waiting[CLASSES];
static uintptr_t top;

static unsigned class_of(size_t size) {
  unsigned class = 0;
  for (size_t part = 32; part < size; class++) part = class & 1 ? part / 3 * 4 : part / 2 * 3;
  return class;
}

static size_t size_of(unsigned class) {
  return class & 1 ? (size_t)48 << (class / 2) : (size_t)32 << (class / 2);
}

void *malloc(size_t size) {
  if (size > 0x40000000) return NULL;
  unsigned class = class_of(size + FRONT);
  struct block *found = waiting[class];
  if (found) {
    waiting[class] = found->next;
    return found;
  }
  if (!top) top = ((uintptr_t)&__heap_base + 15) & ~(uintptr_t)15;
  uintptr_t end = top + size_of(class);
  size_t missing = end > __builtin_wasm_memory_size(0) * PAGE ? end - __builtin_wasm_memory_size(0) * PAGE : 0;
  if (missing && __builtin_wasm_memory_grow(0, (missing + PAGE - 1) / PAGE) == (size_t)-1) return NULL;
  *(unsigned *)top = class;
  void *block = (void *)(top + FRONT);
  top = end;
  return block;
}

void free(void *pointer) {
  if (!pointer) return;
  unsigned class = *(unsigned *)((uintptr_t)pointer - FRONT);
  if (class >= CLASSES) return free((char *)pointer - class);
  ((struct block *)pointer)->next = waiting[class];
  waiting[class] = pointer;
}

/** All blocks begin at a multiple of 16. For more, there is one inside of a larger block, with the way back in front. */
void *aligned_alloc(size_t to, size_t size) {
  char *block = malloc(size + (to > 16 ? to + CLASSES : 0));
  uintptr_t place = to > 16 ? ((uintptr_t)block + CLASSES + to - 1) & -to : (uintptr_t)block;
  if (!block || place == (uintptr_t)block) return block;
  *(unsigned *)(place - FRONT) = place - (uintptr_t)block;
  return (void *)place;
}

int posix_memalign(void **to, size_t part, size_t size) {
  *to = aligned_alloc(part, size);
  return *to ? 0 : 12; // ENOMEM
}

void *memset(void *to, int value, size_t size) {
  __builtin_memset_inline(to, value, 0);
  __asm__("local.get %0\nlocal.get %1\nlocal.get %2\nmemory.fill 0" : : "r"(to), "r"(value), "r"(size) : "memory");
  return to;
}

void *memcpy(void *restrict to, const void *restrict from, size_t size) {
  __asm__("local.get %0\nlocal.get %1\nlocal.get %2\nmemory.copy 0, 0" : : "r"(to), "r"(from), "r"(size) : "memory");
  return to;
}

void *memmove(void *to, const void *from, size_t size) {
  __asm__("local.get %0\nlocal.get %1\nlocal.get %2\nmemory.copy 0, 0" : : "r"(to), "r"(from), "r"(size) : "memory");
  return to;
}

int memcmp(const void *a, const void *b, size_t size) {
  const unsigned char *one = a, *other = b;
  for (size_t at = 0; at < size; at++) if (one[at] != other[at]) return one[at] - other[at];
  return 0;
}

void *calloc(size_t count, size_t size) {
  if (size && count > (size_t)-1 / size) return NULL;
  void *block = malloc(count * size);
  return block ? memset(block, 0, count * size) : NULL;
}

void *realloc(void *pointer, size_t size) {
  if (!pointer) return malloc(size);
  unsigned class = *(unsigned *)((uintptr_t)pointer - FRONT);
  // Nobody moves a block that has to begin at a certain place.
  if (class >= CLASSES) __builtin_trap();
  size_t had = size_of(class) - FRONT;
  if (size <= had) return pointer;
  void *block = malloc(size);
  if (!block) return NULL;
  memcpy(block, pointer, had);
  free(pointer);
  return block;
}

// The C library asks for its own memory under these names. It would bring another allocator along, which takes the same
// memory as this one.
void *__libc_malloc(size_t size) { return malloc(size); }
void *__libc_calloc(size_t count, size_t size) { return calloc(count, size); }
void *__libc_realloc(void *pointer, size_t size) { return realloc(pointer, size); }
void __libc_free(void *pointer) { free(pointer); }

size_t strlen(const char *text) {
  size_t length = 0;
  while (text[length]) length++;
  return length;
}

// Only for errors that cannot happen here.
void exit(int code) { __builtin_trap(); }
void abort(void) { __builtin_trap(); }
