#include <stdio.h>
#include <stdlib.h>

int square(int);

int main(int count, char **words) {
  for (int n = 0; n < (count > 1 ? atoi(words[1]) : 3); n++) printf("%d\n", square(n));
}
