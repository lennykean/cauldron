#include <math.h>

/* The only rounding mode of wasm is the default one. */
double rint(double x)
{
	return __builtin_rint(x);
}
