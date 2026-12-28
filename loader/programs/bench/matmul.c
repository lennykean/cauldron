// Matrix multiplication: small inner loops over memory, typical of numeric code.
#include <stdio.h>
#define N 128

static double a[N][N], b[N][N], c[N][N];

int main(void) {
  for (int i = 0; i < N; i++)
    for (int j = 0; j < N; j++) {
      a[i][j] = (double)(i * j % 7) + 0.5;
      b[i][j] = (double)((i + j) % 5) - 1.25;
    }
  for (int round = 0; round < 14; round++)
    for (int i = 0; i < N; i++)
      for (int j = 0; j < N; j++) {
        double sum = 0;
        for (int k = 0; k < N; k++) sum += a[i][k] * b[k][j];
        c[i][j] += sum;
      }
  double trace = 0;
  for (int i = 0; i < N; i++) trace += c[i][i];
  printf("matmul %.3f\n", trace);
  return 0;
}
