<?php
// Loops, functions, arrays and strings.
function fib(int $n): int { return $n < 2 ? $n : fib($n - 1) + fib($n - 2); }
echo fib(27), "\n";
$sieve = array_fill(0, 500_000, true);
for ($i = 2; $i * $i < 500_000; $i++) if ($sieve[$i]) for ($j = $i * $i; $j < 500_000; $j += $i) $sieve[$j] = false;
echo count(array_filter($sieve)) - 2, "\n";
$counts = [];
for ($i = 0; $i < 500_000; $i++) $counts['key' . $i % 1000] = ($counts['key' . $i % 1000] ?? 0) + $i;
ksort($counts);
echo count($counts), ' ', array_sum($counts), "\n";
$z = 0.0;
for ($i = 1; $i < 1_000_000; $i++) $z += sin($i) / $i;
printf("%.9f\n", $z);
echo strlen(str_replace('a', 'bb', str_repeat('banana', 100_000))), ' ', md5(str_repeat('x', 5_000_000)), "\n";
