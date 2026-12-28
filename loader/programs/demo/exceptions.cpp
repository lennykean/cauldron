// C++ exceptions through several functions, with destructors and handlers that
// take long enough to be interrupted and saved themselves.
#include <cstdio>
#include <cstring>
#include <stdexcept>
#include <string>

static unsigned total = 1;

// A loop, so that check-ins happen here
__attribute__((noinline)) static unsigned work(unsigned rounds) {
  unsigned x = rounds;
  for (unsigned i = 0; i < rounds; i++) x = x * 1103515245u + (x >> 7) + i;
  return x;
}

struct Guard {
  unsigned weight;
  // Runs while an exception passes through
  ~Guard() { total = total * 33 + work(weight); }
};

struct Custom {
  int code;
  double value;
};

__attribute__((noinline)) static int risky(int n) {
  Guard guard{3};
  work(4);
  if (n % 3 == 0) throw std::runtime_error("number " + std::to_string(n));
  if (n % 5 == 0) throw n;
  if (n % 7 == 0) throw Custom{n, n / 4.0};
  return n + (int)(work(5) % 7);
}

__attribute__((noinline)) static int middle(int n) {
  Guard guard{2};
  try {
    Guard inner{4};
    return risky(n) * 2;
  } catch (int code) {
    total += work(6);
    if (code % 2) throw;  // the same exception again
    return -code;
  } catch (const Custom &c) {
    // Another exception while this one is being handled
    try {
      if (c.code > 60) throw std::logic_error("large");
    } catch (const std::logic_error &) {
      total += work(3);
      throw;
    }
    return (int)(c.value * 8) + (int)(work(3) % 5);
  }
}

__attribute__((noinline)) static int outer(int n) {
  try {
    return middle(n);
  } catch (const std::exception &e) {
    Guard guard{5};
    total = total * 31 + (unsigned)strlen(e.what()) + work(7);
    return 1000 + n;
  } catch (...) {
    total ^= work(2);
    return 2000 + n;
  }
}

int main() {
  long sum = 0;
  for (int n = 1; n <= 120; n++) sum = sum * 3 % 1000003 + outer(n);
  printf("exceptions %ld %u\n", sum, total);
  return 0;
}
